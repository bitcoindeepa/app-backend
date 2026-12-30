import {
  forgetRemovedLink,
  forgetRemovedLinksOf,
  isRemovedLink,
  rememberRemovedLink,
} from '../ceypass/removed-link';
import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { usernameUnavailableReason } from './username';
import {
  isAppAccountId,
  accountIdForTelegramId,
  telegramIdOfMember,
} from './member-id';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import { MemberWalletService } from '../member-wallet/member-wallet.service';
import { InboxService } from '../notification/inbox.service';
import {
  TelegramLoggerService,
  userField,
} from '../telegram-logger/telegram-logger.service';
import { LarkService } from '../lark/lark.service';
import { CeyPassKycService } from '../ceypass/ceypass-kyc.service';
import { forgetImports } from '../ceypass/ceypass-import-records';
import { CeyPassAccountService } from '../ceypass/ceypass-account.service';
import type { CeyPassState } from '../ceypass/ceypass-state';
import { kycIssuesFrom } from '../didit/kyc-issues.util';
import { verifiedNameFrom } from '../didit/verified-name.util';
import { toDateOnly } from '../didit/document-expiry.util';
import { diditSessionConsoleUrl } from '../didit/console-url.util';
import { errorMessage } from '../../common/error-message';
import { cleanTgUsername } from '../../common/tg-username';
import {
  DiditStatusMapping,
  KycStatus,
  KycStatusType,
} from './enums/kyc-status.enum';

const REJECTION_REASONS: Record<string, string> = {
  Expired: 'Verification session expired',
  Abandoned: 'Verification was abandoned by user',
  'Kyc Expired': 'Previous KYC verification has expired',
  'In Review': 'Verification is under manual review',
  Resubmitted: 'Reviewer asked to redo some verification steps',
};

// Once a session has one of these results, a late "Not Started"/"In Progress"
// update for the same session must not overwrite it.
const FINAL_KYC_STATUSES: string[] = [
  KycStatus.APPROVED,
  KycStatus.DECLINED,
  KycStatus.IN_REVIEW,
  KycStatus.EXPIRED,
  KycStatus.ABANDONED,
  KycStatus.KYC_EXPIRED,
];

export interface User {
  id: string;
  first_name: string;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  country: string | null;
  kyc_status?: KycStatusType;
  kyc_session_id?: string;
  kyc_provider?: 'didit' | 'ceypass' | null;
  kyc_verified_at?: Date;
  kyc_rejection_reason?: string;
  /** Name Didit verified from the ID (first/last_name are the Telegram name) */
  kyc_full_name?: string | null;
  /** When the verified ID document expires (DATE; set on approval, cleared otherwise) */
  kyc_document_expires_on?: Date | string | null;
  /** The expiry date the "document expires soon" reminder was sent for */
  kyc_expiry_reminder_sent_for?: Date | string | null;
  /** Seed of the user's DiceBear avatar (the app draws it); null = drawn from the id */
  avatar_seed?: string | null;
  /** The member's Bitcoin Deepa @username (not Telegram's); claimed once, permanent */
  username?: string | null;
  /** Their Telegram username as of their last login (logs only; not unique) */
  tg_username?: string | null;
  /** The UUID the bot uses for their wallet (member-id.ts); null on rows from before it */
  account_id?: string | null;
  /** Telegram ID (bigint, so a string from pg); null without Telegram */
  telegram_id?: string | null;
  /** Their CeyPass link (`lnk_...`), from their first Sign in with CeyPass */
  ceypass_link_id?: string | null;
  /** CeyPass's word on the linked account (ceypass-state.ts); null = fine */
  ceypass_state?: CeyPassState | null;
  /** Folded into another member (CeyPass switchover): can't sign in */
  retired_at?: Date | null;
  /** The member they were folded into */
  retired_into?: string | null;
  /** 'pending': the app asks this CeyPass member whether they use Telegram */
  telegram_question?: string | null;
}

export interface TelegramProfile {
  id: string;
  first_name: string;
  last_name?: string;
  /** Their Telegram username from this login (none = they have none) */
  tg_username?: string | null;
}

export { cleanTgUsername };

export interface KycStatusUpdate {
  kyc_status: KycStatusType;
  kyc_verified_at?: Date | null;
  /** Who runs their KYC; Didit writes 'didit' */
  kyc_provider?: 'didit' | 'ceypass';
  kyc_rejection_reason?: string | null;
  kyc_full_name?: string | null;
  /** YYYY-MM-DD */
  kyc_document_expires_on?: string | null;
}

export interface KycStatusInfo {
  status: KycStatusType;
  verified_at?: Date | null;
  /** When the Didit-verified ID expires (YYYY-MM-DD); null when unknown or CeyPass runs KYC */
  document_expires_on: string | null;
  rejection_reason?: string | null;
  session_id?: string | null;
}

/** A CeyPass member's name until CeyPass shares one (`profile` scope) */
export const DEFAULT_MEMBER_NAME = 'Bitcoin Deepa member';

const cleanName = (name?: string): string | undefined =>
  name?.trim().slice(0, 100) || undefined;

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly telegramLogger: TelegramLoggerService,
    private readonly larkService: LarkService,
    private readonly configService: ConfigService,
    private readonly ceypassKyc: CeyPassKycService,
    private readonly ceypassAccount: CeyPassAccountService,
    private readonly memberWallets: MemberWalletService,
    private readonly inbox: InboxService,
  ) {}

  /**
   * The member with this Telegram ID: by `user.telegram_id`, else a row from
   * before that column whose `user.id` is still the Telegram ID. Never by
   * `user.id` alone: after the re-key `user.id` is the account ID.
   */
  async findTelegramMember(telegramId: string): Promise<User | undefined> {
    if (!/^[1-9][0-9]{0,18}$/.test(telegramId)) return undefined;
    return (
      this.knexService
        .knex<User>('user')
        // A retired member (folded into another one) is never found
        .whereNull('retired_at')
        .where((w) => {
          void w.where('telegram_id', telegramId).orWhere((q) => {
            void q.where('id', telegramId).whereNull('telegram_id');
          });
        })
        // Both can't match two rows (telegram_id is unique, and a row whose id
        // is a Telegram ID has that telegram_id or none); prefer the column
        .orderByRaw('(telegram_id IS NULL)')
        .first()
    );
  }

  /**
   * A Telegram login: the member with this Telegram ID (their names and
   * Telegram username refreshed), else a new one whose `user.id` is their
   * account ID (uuidv5 of the Telegram ID, member-id.ts). Returns the member.
   */
  async upsertTelegramUser(profile: TelegramProfile): Promise<User> {
    const tgUsername = cleanTgUsername(profile.tg_username);
    const knex = this.knexService.knex;
    let member = await this.findTelegramMember(profile.id);
    if (!member) {
      const accountId = accountIdForTelegramId(profile.id);
      // Two first logins racing (or the previous release inserting the same
      // person with their Telegram ID as id): the unique indexes decide, and
      // the loser reads the winner's row below
      await knex('user')
        .insert({
          id: accountId,
          account_id: accountId,
          telegram_id: profile.id,
          first_name: profile.first_name,
          last_name: profile.last_name ?? null,
          tg_username: tgUsername,
        })
        .onConflict()
        .ignore();
      member =
        (await this.findTelegramMember(profile.id)) ??
        (await this.reviveTelegramMember(profile));
      if (!member) throw new Error('Telegram member was not created');
      await this.memberWallets.syncMember(member);
      return member;
    }
    // Once the member completes their profile (legal name used for PayHere
    // billing), stop overwriting it with their Telegram display name
    if (!member.email) {
      await knex('user')
        .where('id', member.id)
        .whereNull('email')
        .update({
          first_name: profile.first_name,
          last_name: profile.last_name ?? null,
        });
    }
    // The Telegram username follows Telegram on every login, profile or not
    // (a rename, or removing it, clears the old one)
    await knex('user')
      .where('id', member.id)
      .whereRaw('tg_username IS DISTINCT FROM ?', [tgUsername])
      .update({ tg_username: tgUsername });
    // Rows written before these columns get them on their next login
    if (!member.account_id || !member.telegram_id) {
      await knex('user')
        .where('id', member.id)
        .whereNull('account_id')
        .update({ account_id: accountIdForTelegramId(profile.id) });
      await knex('user')
        .where('id', member.id)
        .whereNull('telegram_id')
        .update({ telegram_id: profile.id, telegram_question: null });
    }
    const current = (await this.getUserById(member.id)) ?? member;
    // Their wallet row (members from before member_wallet get it here too)
    await this.memberWallets.syncMember(current);
    return current;
  }

  /**
   * This Telegram account's own member, retired when it was joined into
   * another one, whose wallet it no longer is (support disconnected that
   * member's CeyPass): they are a member again. Everything they had stayed
   * with the other member, so this starts empty; their sats are in their own
   * bot wallet. Undefined while it is still someone's wallet.
   */
  private async reviveTelegramMember(
    profile: TelegramProfile,
  ): Promise<User | undefined> {
    const held = await this.memberWallets.telegramWallet(profile.id);
    if (held) {
      const holder = await this.getUserById(held.user_id);
      return holder?.retired_at ? undefined : holder;
    }
    const accountId = accountIdForTelegramId(profile.id);
    const updated = await this.knexService
      .knex('user')
      .where((q) => {
        void q.where('id', accountId).orWhere('account_id', accountId);
      })
      .whereNotNull('retired_at')
      .update({
        retired_at: null,
        retired_into: null,
        telegram_id: profile.id,
        first_name: profile.first_name,
        last_name: profile.last_name ?? null,
        tg_username: cleanTgUsername(profile.tg_username),
        ceypass_link_id: null,
        ceypass_state: null,
      });
    if (updated) {
      this.logger.log(`Telegram member ${accountId} is a member again`);
    }
    return this.findTelegramMember(profile.id);
  }

  /** The member signed in to CeyPass with this link (CeyPass's per-app id) */
  async getUserByCeyPassLink(linkId: string): Promise<User | undefined> {
    return this.knexService
      .knex<User>('user')
      .where('ceypass_link_id', linkId)
      .whereNull('retired_at')
      .first();
  }

  /**
   * "Telegram added to a web member": a member who joined with Sign in with
   * CeyPass opened the Mini App, and CeyPass says it's them. Saves their
   * Telegram ID (and Telegram username) on that member, only if they have
   * none; their `user.id` (their app account ID) stays. False when it
   * couldn't (they got one meanwhile, or the Telegram ID is someone else's).
   */
  async attachTelegram(
    memberId: string,
    profile: TelegramProfile,
  ): Promise<boolean> {
    try {
      const updated = await this.knexService
        .knex('user')
        .where('id', memberId)
        .whereNull('telegram_id')
        .whereNull('retired_at')
        .update({
          telegram_id: profile.id,
          tg_username: cleanTgUsername(profile.tg_username),
          // They have Telegram now: nothing to ask
          telegram_question: null,
        });
      return updated === 1;
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') return false;
      throw error;
    }
  }

  /** The member answered the "do you use Telegram?" question (either way) */
  async answerTelegramQuestion(memberId: string): Promise<void> {
    await this.knexService
      .knex('user')
      .where('id', memberId)
      .whereNotNull('telegram_question')
      .update({ telegram_question: null });
  }

  /**
   * A member who joined through CeyPass, without Telegram: their account ID
   * is a new random (v4) UUID and is also their user.id (member-id.ts).
   * The unique index settles two first sign-ins racing: the loser reads the
   * winner's row.
   */
  async createCeyPassMember(profile: {
    linkId: string;
    name?: string;
  }): Promise<{ member: User; created: boolean }> {
    const accountId = randomUUID();
    const [created] = await this.knexService
      .knex<User>('user')
      .insert({
        id: accountId,
        account_id: accountId,
        ceypass_link_id: profile.linkId,
        // The app asks whether they also use Telegram (GET /user/me)
        telegram_question: 'pending',
        first_name: cleanName(profile.name) ?? DEFAULT_MEMBER_NAME,
      })
      .onConflict('ceypass_link_id')
      .ignore()
      .returning('*');
    // Not created: another sign-in of theirs, at the same moment, made it
    const user = created ?? (await this.getUserByCeyPassLink(profile.linkId));
    if (!user) throw new Error('CeyPass member was not created');
    await this.memberWallets.syncMember(user);
    return { member: user, created: !!created };
  }

  /**
   * The name a member asked CeyPass to call them (`profile` scope), for a
   * member still on the default name. A name they already have (Telegram's,
   * or one set earlier) is never replaced.
   */
  async adoptCeyPassName(userId: string, name?: string): Promise<void> {
    const clean = cleanName(name);
    if (!clean) return;
    await this.knexService
      .knex('user')
      .where('id', userId)
      .where((q) => {
        void q
          .whereNull('first_name')
          .orWhere('first_name', DEFAULT_MEMBER_NAME);
      })
      .update({ first_name: clean, last_name: null });
  }

  /**
   * Connect a CeyPass account to an existing member (a Telegram member who
   * signs in to CeyPass from settings). 'in_use': that CeyPass account is
   * another member's; 'other_account': this member already has a different
   * one. Connecting the same one again is fine. A member who must connect
   * again (needs_reconnect) gets their link back by connecting the same
   * account (CeyPass gives the same link back). A different account replaces
   * the dead link only when the old account is gone (reconnectRule);
   * otherwise 'reconnect_same_account', and nothing changes (no switchover
   * either: that only runs on 'in_use'). Throws when CeyPass can't say which.
   *
   * `by`: the member is connecting it themselves, from session `sessionId`;
   * without it, CeyPass named them at a launch. Checked again under the row
   * lock, as support may be taking the link off right now: the session must
   * still be live ('signed_out'), a launch must not bring back a link support
   * removed ('other_account').
   * `sameLinkOnly`: from a Telegram account that is only another wallet of
   * theirs. It may have changed hands since, so it can renew the link they
   * have, never put another one on them, also when theirs is gone.
   */
  async connectCeyPass(
    userId: string,
    linkId: string,
    by?: { sessionId: string; sameLinkOnly?: boolean },
  ): Promise<
    | 'signed_out'
    | 'connected'
    | 'in_use'
    | 'other_account'
    | 'reconnect_same_account'
  > {
    const current = await this.getUserOrThrow(userId);
    if (by?.sameLinkOnly && current.ceypass_link_id !== linkId) {
      return 'reconnect_same_account';
    }
    if (
      current.ceypass_state === 'needs_reconnect' &&
      current.ceypass_link_id &&
      current.ceypass_link_id !== linkId &&
      (await this.ceypassAccount.reconnectRule(current.ceypass_link_id)) ===
        'same'
    ) {
      return 'reconnect_same_account';
    }
    const owner = await this.getUserByCeyPassLink(linkId);
    if (owner && owner.id !== userId) return 'in_use';
    try {
      const result = await this.knexService.knex.transaction(async (trx) => {
        const locked = await trx<User>('user')
          .where('id', userId)
          .forUpdate()
          .first();
        if (!locked || locked.retired_at) return 'signed_out' as const;
        if (by) {
          const live = await trx('user_session')
            .where({ id: by.sessionId, user_id: userId })
            .whereNull('revoked_at')
            .first<{ id: string } | undefined>('id');
          if (!live) return 'signed_out' as const;
        }
        const same = locked.ceypass_link_id === linkId;
        if (by?.sameLinkOnly && !same) return 'reconnect_same_account' as const;
        if (
          !by &&
          !same &&
          (await isRemovedLink(trx, telegramIdOfMember(locked), linkId))
        ) {
          return 'other_account' as const;
        }
        const updated = await trx('user')
          .where('id', userId)
          .where((q) => {
            void q
              .whereNull('ceypass_link_id')
              .orWhere('ceypass_link_id', linkId)
              .orWhere('ceypass_state', 'needs_reconnect');
          })
          .update({
            ceypass_link_id: linkId,
            ceypass_state: this.endReconnect(),
          });
        if (updated !== 1) return undefined;
        if (!same) {
          await this.memberWallets.forgetCeyPassTelegram(userId, trx);
          await forgetImports(trx, userId);
        }
        // They connected it themselves, signed in: it is theirs again
        if (by) {
          await forgetRemovedLink(trx, telegramIdOfMember(locked), linkId);
        }
        return 'connected' as const;
      });
      if (result) return result;
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') return 'in_use';
      throw error;
    }
    const user = await this.getUserOrThrow(userId);
    return user.ceypass_link_id === linkId ? 'connected' : 'other_account';
  }

  /** ceypass_state without needs_reconnect (on_hold stays: CeyPass ends it) */
  private endReconnect(): Knex.Raw {
    return this.knexService.knex.raw(
      "CASE WHEN ceypass_state = 'needs_reconnect' THEN NULL ELSE ceypass_state END",
    );
  }

  /**
   * The member signed in to CeyPass with their link again: it works, so
   * needs_reconnect is over (never on_hold: only CeyPass's status ends that)
   */
  async clearReconnect(userId: string, linkId: string): Promise<void> {
    await this.knexService
      .knex('user')
      .where({
        id: userId,
        ceypass_link_id: linkId,
        ceypass_state: 'needs_reconnect',
      })
      .update({ ceypass_state: null });
  }

  /** Support took this CeyPass link off the member's Telegram account */
  async ceypassLinkRemoved(user: User, linkId: string): Promise<boolean> {
    return isRemovedLink(
      this.knexService.knex,
      telegramIdOfMember(user),
      linkId,
    );
  }

  /** The same for a Telegram account that may have no member */
  async ceypassLinkRemovedFrom(
    telegramId: string,
    linkId: string,
  ): Promise<boolean> {
    return isRemovedLink(this.knexService.knex, telegramId, linkId);
  }

  /** Members retired into this one, or into one of those (switchover) */
  async membersJoinedInto(userId: string): Promise<string[]> {
    const { rows } = await this.knexService.knex.raw<{
      rows: { id: string }[];
    }>(
      `WITH RECURSIVE joined(id) AS (
         SELECT id FROM "user" WHERE retired_into = ?
         UNION
         SELECT u.id FROM "user" u JOIN joined j ON u.retired_into = j.id
       ) SELECT id FROM joined`,
      [userId],
    );
    return rows.map((row) => row.id);
  }

  /** Support lets CeyPass link this Telegram account by itself again */
  async allowCeyPassLinksOf(telegramId: string): Promise<number> {
    return forgetRemovedLinksOf(this.knexService.knex, telegramId);
  }

  /**
   * Remove the member's CeyPass link and end every session, in one
   * transaction. Telegram accounts that came in through that link go with it
   * (detachOtherTelegrams): one left behind could sign in as them and link it
   * again. A member without Telegram keeps the link: CeyPass is how they sign
   * in (only_sign_in).
   *
   * A member who joined on the web got even their own Telegram account
   * through CeyPass, so a taken-over CeyPass could have put it there: support
   * must say which of the two is really theirs (choose). `keep`:
   * - telegram: as above;
   * - ceypass: the link stays and every Telegram account goes.
   */
  async disconnectCeyPass(
    userId: string,
    keep?: 'telegram' | 'ceypass',
  ): Promise<
    | { sessionsEnded: number }
    | 'not_connected'
    | 'only_sign_in'
    | 'choose'
    | 'only_telegram'
  > {
    return this.knexService.knex.transaction(async (trx) => {
      const user = await trx<User>('user')
        .where('id', userId)
        .whereNull('retired_at')
        .forUpdate()
        .first();
      const linkId = user?.ceypass_link_id;
      if (!user || !linkId) return 'not_connected';
      const own = telegramIdOfMember(user);
      if (!own) return 'only_sign_in';
      const joinedOnWeb = isAppAccountId(user.id);
      if (joinedOnWeb && !keep) return 'choose';
      if (!joinedOnWeb && keep === 'ceypass') return 'only_telegram';

      await trx('user')
        .where('id', userId)
        .update(
          keep === 'ceypass'
            ? { telegram_id: null, tg_username: null }
            : { ceypass_link_id: null, ceypass_state: this.endReconnect() },
        );
      const removed = await this.memberWallets.detachOtherTelegrams(
        keep === 'ceypass' ? { ...user, telegram_id: null } : user,
        trx,
      );
      await this.memberWallets.forgetCeyPassTelegram(userId, trx);
      if (keep !== 'ceypass') await forgetImports(trx, userId);
      // CeyPass still names these Telegram accounts: never linked again by
      // that alone
      await rememberRemovedLink(trx, [...new Set([own, ...removed])], linkId);
      if (removed.length > 0) {
        this.logger.warn(
          `Telegram ${removed.join(', ')} removed from ${userId} by support`,
        );
      }
      const sessionsEnded = await trx('user_session')
        .where('user_id', userId)
        .whereNull('revoked_at')
        .update({ revoked_at: new Date() });
      return { sessionsEnded };
    });
  }

  /**
   * What the checkout step asked for: the phone (ours), and an address used
   * only until CeyPass has the one on their ID. Never name or email: CeyPass
   * holds those.
   */
  async saveCheckoutDetails(
    id: string,
    details: { phone?: string; address?: string; city?: string },
  ): Promise<void> {
    const update: Record<string, string> = {};
    if (details.phone) update.phone = details.phone;
    if (details.address) update.address = details.address.trim();
    if (details.city) update.city = details.city.trim();
    if (!Object.keys(update).length) return;
    await this.knexService.knex('user').where('id', id).update(update);
  }

  async setAvatarSeed(id: string, seed: string): Promise<void> {
    await this.knexService
      .knex('user')
      .where('id', id)
      .update({ avatar_seed: seed });
  }

  /** A member by their (normalized) Bitcoin Deepa username */
  async getUserByUsername(username: string): Promise<User | undefined> {
    return this.knexService.knex<User>('user').where({ username }).first();
  }

  /** null if the (normalized) username can be claimed, else why not */
  async usernameUnavailableReason(username: string): Promise<string | null> {
    const format = usernameUnavailableReason(username, false);
    if (format) return format;
    return usernameUnavailableReason(
      username,
      !!(await this.getUserByUsername(username)),
    );
  }

  /**
   * Claim a username, once: it never changes after this. 409 when the user
   * already has one, or it's reserved or taken (also when someone else
   * claims it at the same moment: the unique index decides).
   */
  async claimUsername(id: string, username: string): Promise<void> {
    const user = await this.getUserOrThrow(id);
    if (user.username) {
      throw new ConflictException(
        `You already have the username @${user.username}`,
      );
    }
    const reason = await this.usernameUnavailableReason(username);
    if (reason) throw new ConflictException(reason);
    try {
      const updated = await this.knexService
        .knex('user')
        .where({ id })
        .whereNull('username')
        .update({ username });
      if (updated === 0) {
        throw new ConflictException('You already have a username');
      }
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') {
        throw new ConflictException('This username is taken');
      }
      throw error;
    }
  }

  async getUserById(id: string): Promise<User | undefined> {
    return this.knexService.knex<User>('user').where('id', id).first();
  }

  async getUserOrThrow(id: string): Promise<User> {
    const user = await this.getUserById(id);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  /** Whether someone with this Telegram ID has signed up */
  async telegramMemberExists(telegramId: string): Promise<boolean> {
    return !!(await this.findTelegramMember(telegramId));
  }

  async updateKycSessionId(userId: string, sessionId: string): Promise<void> {
    await this.knexService.knex('user').where('id', userId).update({
      kyc_session_id: sessionId,
      kyc_status: KycStatus.IN_PROGRESS,
      kyc_provider: 'didit',
    });
  }

  /**
   * Save a Didit verification result (from the webhook, or read back from
   * Didit when the webhook was missed). Returns the stored status, or null
   * when the update was ignored.
   */
  async applyDiditResult(
    userId: string,
    currentStatus: string | undefined,
    didit: {
      status: string;
      failure_reason?: string | null;
      /** Name read from the ID; kept on approval, cleared otherwise */
      verifiedName?: string | null;
      /** ID document expiry (YYYY-MM-DD); kept on approval, cleared otherwise */
      documentExpiresOn?: string | null;
      /** For the admin alerts (declined, in review) */
      session_id?: string;
      decision?: Record<string, unknown>;
    },
  ): Promise<KycStatus | null> {
    const dbStatus = DiditStatusMapping[didit.status];
    if (!dbStatus) {
      // e.g. "Awaiting User" (KYB only) - nothing to do for a KYC user
      this.logger.warn(`Ignoring Didit status: ${didit.status}`);
      return null;
    }

    const isProgressUpdate =
      didit.status === 'Not Started' || didit.status === 'In Progress';
    if (
      isProgressUpdate &&
      currentStatus &&
      FINAL_KYC_STATUSES.includes(currentStatus)
    ) {
      this.logger.warn(
        `Ignoring late "${didit.status}" update for user ${userId} (already ${currentStatus})`,
      );
      return null;
    }

    const approved = didit.status === 'Approved';
    const rejectionReason = approved
      ? null
      : didit.status === 'Declined'
        ? didit.failure_reason || 'Verification declined'
        : (REJECTION_REASONS[didit.status] ?? null);

    await this.updateKycStatus(userId, {
      kyc_status: dbStatus,
      kyc_verified_at: approved ? new Date() : null,
      kyc_provider: 'didit',
      kyc_rejection_reason: rejectionReason,
      kyc_full_name: approved ? (didit.verifiedName ?? null) : null,
      kyc_document_expires_on: approved
        ? (didit.documentExpiresOn ?? null)
        : null,
    });
    if (approved && !didit.verifiedName) {
      this.logger.warn(
        `KYC approved for user ${userId} without a verified name; it is fetched from Didit when needed`,
      );
    }
    if (approved && !didit.documentExpiresOn) {
      this.logger.warn(
        `KYC approved for user ${userId} without a document expiry date; no reminder will be sent before it expires`,
      );
    }

    this.logger.log(
      `Updated KYC status for user ${userId} to ${dbStatus} (Didit: ${didit.status}${rejectionReason ? `, reason: ${rejectionReason}` : ''})`,
    );

    // Once per decline: a retried webhook for an already declined user
    // doesn't alert again; a new attempt that is declined does
    if (
      dbStatus === KycStatus.DECLINED &&
      currentStatus !== KycStatus.DECLINED
    ) {
      await this.alertKycDeclined(userId, rejectionReason, didit);
    }
    // Once per move into review: Didit repeats the status on later updates
    // of the same session; a session that leaves review and comes back
    // (e.g. after a resubmission) notifies again
    if (
      dbStatus === KycStatus.IN_REVIEW &&
      currentStatus !== KycStatus.IN_REVIEW
    ) {
      await this.notifyKycInReview(userId, didit);
    }
    // The member hears about a final result or a review once per change
    if (
      didit.session_id &&
      dbStatus !== currentStatus &&
      (dbStatus === KycStatus.APPROVED ||
        dbStatus === KycStatus.DECLINED ||
        dbStatus === KycStatus.IN_REVIEW)
    ) {
      await this.inbox.kycResult(userId, dbStatus, didit.session_id);
    }
    return dbStatus;
  }

  /**
   * Tell the Lark KYC group that a session needs a manual decision, with a
   * link to it in the Didit console (best effort, never throws).
   */
  private async notifyKycInReview(
    userId: string,
    didit: { session_id?: string; decision?: Record<string, unknown> },
  ): Promise<void> {
    try {
      const user = await this.getUserById(userId);
      // Not stored yet for some members: the logger asks the bot (and stores it)
      const tgUsername =
        user?.tg_username ??
        (await this.telegramLogger
          .describeUsers([userId])
          .then((found) => found.get(userId)?.telegram)
          .catch(() => undefined));
      const diditUrl = diditSessionConsoleUrl(
        this.configService.get<string>('DIDIT_CONSOLE_PATH'),
        didit.session_id,
      );
      const sent = await this.larkService.sendKycInReview({
        subject: 'Bitcoin Deepa member',
        fields: [
          // kyc_full_name is only stored on approval; until then the name is
          // what Didit read off the ID, carried in the webhook's decision
          { label: 'Name (from ID)', value: verifiedNameFrom(didit.decision) },
          { label: 'User ID', value: userId },
          { label: 'Username', value: user?.username && `@${user.username}` },
          {
            label: 'Telegram',
            value: tgUsername && `@${tgUsername}`,
          },
          { label: 'Email', value: user?.email },
          // Without a console link, the reviewer can still search the session
          { label: 'Didit session', value: diditUrl ? null : didit.session_id },
        ],
        diditUrl,
      });
      if (sent) {
        this.logger.log(
          `Sent Lark In Review notification for user ${userId} (session ${didit.session_id ?? 'unknown'})`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Lark In Review notification for user ${userId} failed: ${errorMessage(error)}`,
      );
    }
  }

  /** Tell the admins a KYC attempt failed, and why (best effort, never throws). */
  private async alertKycDeclined(
    userId: string,
    reason: string | null,
    didit: { session_id?: string; decision?: Record<string, unknown> },
  ): Promise<void> {
    try {
      const issues = kycIssuesFrom(didit.decision);
      const lines = [
        'KYC verification declined',
        `Reason: ${reason ?? 'Verification declined'}`,
        ...(issues.length > 0
          ? ['Issues:', ...issues.map((issue) => `- ${issue}`)]
          : []),
        ...(didit.session_id ? [`Didit session: ${didit.session_id}`] : []),
      ];
      await this.telegramLogger.logAlert('KYC', lines.join('\n'), {
        fields: [userField(userId)],
      });
    } catch (error) {
      this.logger.error(
        `KYC decline alert for user ${userId} failed: ${errorMessage(error)}`,
      );
    }
  }

  async updateKycStatus(
    userId: string,
    kycUpdate: KycStatusUpdate,
  ): Promise<void> {
    await this.knexService.knex('user').where('id', userId).update(kycUpdate);
  }

  async getUserByKycSessionId(sessionId: string): Promise<User | undefined> {
    return this.knexService
      .knex<User>('user')
      .where('kyc_session_id', sessionId)
      .first();
  }

  /**
   * The member's KYC as every gate reads it (KycVerifiedGuard, /user/me,
   * /user/kyc/status): live from CeyPass while it runs KYC (not in CeyPass =
   * not started), else the stored Didit result.
   */
  async getKycStatus(userId: string): Promise<KycStatusInfo> {
    const user = await this.getUserOrThrow(userId);
    if (!this.ceypassKyc.isEnabled()) return this.toKycStatus(user);
    const kyc = await this.ceypassKyc.kycFor(user);
    return {
      status: kyc.status,
      verified_at: kyc.verified_at,
      // CeyPass doesn't share it, and the stored one is an old Didit result's
      document_expires_on: null,
      rejection_reason: kyc.rejection_reason,
      session_id: null,
    };
  }

  toKycStatus(user: User): KycStatusInfo {
    return {
      status: user.kyc_status || KycStatus.NOT_STARTED,
      verified_at: user.kyc_verified_at,
      document_expires_on: toDateOnly(user.kyc_document_expires_on),
      rejection_reason: user.kyc_rejection_reason,
      session_id: user.kyc_session_id,
    };
  }
}
