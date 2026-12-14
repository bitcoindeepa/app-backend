import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import { BitcoinDeepaService } from '../bitcoindeepa/bitcoindeepa.service';
import { MemberWalletService } from '../member-wallet/member-wallet.service';
import { telegramIdOfMember } from '../user/member-id';
import type { User } from '../user/user.service';
import { errorMessage } from '../../common/error-message';
import { liveCeyPassLink } from '../ceypass/ceypass-state';

/**
 * What a switchover did:
 * - kept_telegram: the link moved to the Telegram member, the web member was
 *   retired into them
 * - moved_to_web: the Telegram ID moved to the web member, the Telegram
 *   member was retired into them: sign in / carry on as `memberId`
 * - conflict: both hold data (or something changed meanwhile): keep today's
 *   `ceypass_in_use`
 * - not_applicable: not this situation (the link's owner has Telegram, ...)
 */
export type SwitchoverResult =
  | { kind: 'kept_telegram' | 'moved_to_web'; memberId: string }
  | { kind: 'conflict' | 'not_applicable' };

/** Tables whose rows make a member "hold data" (they name the member) */
const DATA_TABLES = [
  'subscription',
  'transaction',
  'buy_order',
  'sell_order',
  'user_bank_account',
] as const;

/**
 * Bitcoin Deepa's own (pre-CeyPass) KYC statuses that hold nothing worth
 * keeping: never started, or a Didit session that was started and never
 * finished (in progress, abandoned, or expired before it was submitted). A
 * finished one is data: APPROVED, IN_REVIEW, DECLINED (a decision on that
 * person) and KYC_EXPIRED (a verification that once passed).
 * CeyPass's own KYC isn't checked: it belongs to the CeyPass account, so it
 * follows the link to whichever member is kept.
 */
export const KYC_UNFINISHED: readonly string[] = [
  'NOT_STARTED',
  'IN_PROGRESS',
  'ABANDONED',
  'EXPIRED',
];

/**
 * One person, two members: a Telegram member T (no CeyPass) gets CeyPass link
 * L at Mini App launch or connect, but L belongs to a web member W who joined
 * with Sign in with CeyPass and has no Telegram. Instead of refusing
 * (`ceypass_in_use`), fold the one without data into the other:
 * - T has data, W empty → L moves to T; W is retired (sessions ended)
 * - T empty, W has data → T's Telegram ID moves to W; T is retired (sessions
 *   ended) and the caller continues as W (the bot's wallet join runs at W's
 *   next Mini App login, which has the initData it needs)
 * - both empty → like the first (keep the Telegram member)
 * - both hold data → conflict, unchanged
 * The retired member's app @username moves to the one kept when they have
 * none (else it's cleared, so it's free again) and its passkeys are deleted,
 * in the same transaction.
 *
 * "Empty" = no subscription, transaction, buy_order, sell_order or
 * user_bank_account rows, no finished KYC (KYC_UNFINISHED), and a bot wallet
 * balance of 0. A
 * balance we can't read counts as not empty: we never retire a member that
 * might hold sats. The balances are read with nothing held (claim / call /
 * record); then one short transaction locks both rows, checks again that
 * nothing changed and that neither has gained data, and moves things.
 */
@Injectable()
export class CeyPassSwitchoverService {
  private readonly logger = new Logger(CeyPassSwitchoverService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly bitcoinDeepa: BitcoinDeepaService,
    private readonly memberWallets: MemberWalletService,
  ) {}

  private get knex() {
    return this.knexService.knex;
  }

  /** T (`telegramMemberId`) was refused link `linkId` because another member holds it */
  async resolve(
    telegramMemberId: string,
    linkId: string,
  ): Promise<SwitchoverResult> {
    const t = await this.member(this.knex, telegramMemberId);
    const w = await this.knex<User>('user')
      .where('ceypass_link_id', linkId)
      .whereNull('retired_at')
      .first();
    const tg = t ? telegramIdOfMember(t) : null;
    // T may hold a dead link (needs_reconnect): it is replaced like none
    if (!t || !w || !tg || liveCeyPassLink(t) || w.id === t.id) {
      return { kind: 'not_applicable' };
    }
    // The link's owner has Telegram too: two Telegram people, not one
    if (telegramIdOfMember(w)) return { kind: 'conflict' };

    const [tEmpty, wEmpty] = await Promise.all([
      this.isEmpty(t.id),
      this.isEmpty(w.id),
    ]);
    if (!tEmpty && !wEmpty) {
      this.logger.warn(
        `CeyPass link ${linkId}: members ${t.id} (Telegram) and ${w.id} (web) both hold data; not merged`,
      );
      return { kind: 'conflict' };
    }
    const keepTelegram = wEmpty;

    const done = await this.knex.transaction(async (trx) => {
      await trx.raw("SET LOCAL lock_timeout = '5s'");
      // Both rows, in id order (no deadlock with another switchover)
      const locked = await trx<User>('user')
        .whereIn('id', [t.id, w.id])
        .orderBy('id')
        .forUpdate()
        .select('*');
      const lt = locked.find((m) => m.id === t.id);
      const lw = locked.find((m) => m.id === w.id);
      const unchanged =
        lt &&
        lw &&
        !lt.retired_at &&
        !lw.retired_at &&
        !liveCeyPassLink(lt) &&
        lw.ceypass_link_id === linkId &&
        telegramIdOfMember(lt) === tg &&
        !telegramIdOfMember(lw);
      if (!unchanged) return false;
      // The one we retire must still hold nothing (its sats were read above)
      const retiring = keepTelegram ? lw : lt;
      if (await this.holdsData(trx, retiring)) return false;

      const now = new Date();
      if (keepTelegram) {
        await trx('user').where('id', w.id).update({
          ceypass_link_id: null,
          retired_at: now,
          retired_into: t.id,
        });
        await trx('user')
          .where('id', t.id)
          .update({ ceypass_link_id: linkId, ceypass_state: null });
      } else {
        await trx('user')
          .where('id', t.id)
          .update({ telegram_id: null, retired_at: now, retired_into: w.id });
        await trx('user')
          .where('id', w.id)
          .update({
            telegram_id: tg,
            tg_username: lt.tg_username ?? null,
            // They have Telegram now: nothing to ask
            telegram_question: null,
          });
      }
      // The app @username is unique: the retired member's goes to the one
      // kept when they have none, else it's freed. Cleared first, so the
      // unique index never sees it twice.
      const keeping = keepTelegram ? lt : lw;
      if (retiring.username) {
        await trx('user').where('id', retiring.id).update({ username: null });
        if (!keeping.username) {
          await trx('user')
            .where('id', keeping.id)
            .update({ username: retiring.username });
        }
      }
      // The retired member's wallet is no longer used (it held nothing). The
      // one kept keeps its own: when it took T's Telegram ID it is an app
      // member, named by its user.id, and the bot joins the two wallets.
      await this.memberWallets.closeAll(retiring.id, trx);
      // Its passkeys could still sign in to nothing: removed
      await trx('user_passkey').where('user_id', retiring.id).del();
      // The retired member is signed out everywhere
      await trx('user_session')
        .where('user_id', retiring.id)
        .whereNull('revoked_at')
        .update({ revoked_at: now });
      return true;
    });
    if (!done) {
      this.logger.warn(
        `CeyPass link ${linkId}: switchover between ${t.id} and ${w.id} not done (changed meanwhile)`,
      );
      return { kind: 'conflict' };
    }
    if (keepTelegram) {
      this.logger.log(
        `CeyPass link ${linkId} moved from web member ${w.id} (retired) to Telegram member ${t.id}`,
      );
      return { kind: 'kept_telegram', memberId: t.id };
    }
    this.logger.log(
      `Telegram ${tg} moved from member ${t.id} (retired) to web member ${w.id} (CeyPass link ${linkId})`,
    );
    return { kind: 'moved_to_web', memberId: w.id };
  }

  private member(db: Knex, id: string): Promise<User | undefined> {
    return db<User>('user').where('id', id).whereNull('retired_at').first();
  }

  /**
   * No rows anywhere, no finished KYC, and a bot balance of exactly 0.
   * `balanceTimeoutMs`: a shorter wait for the bot (a timeout = not empty)
   */
  async isEmpty(memberId: string, balanceTimeoutMs?: number): Promise<boolean> {
    const member = await this.member(this.knex, memberId);
    if (!member || (await this.holdsData(this.knex, member))) return false;
    try {
      const balance = await this.bitcoinDeepa.getUserBalance(
        memberId,
        balanceTimeoutMs,
      );
      // Unreadable = not empty: never retire someone who might hold sats
      return balance.success === true && Number(balance.balance) === 0;
    } catch (error) {
      this.logger.warn(
        `Bot balance of ${memberId} unreadable: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  private async holdsData(db: Knex, member: User): Promise<boolean> {
    if (member.kyc_status && !KYC_UNFINISHED.includes(member.kyc_status)) {
      return true;
    }
    for (const table of DATA_TABLES) {
      const row = await db(table)
        .where('user_id', member.id)
        .first<{ one: number } | undefined>(db.raw('1 as one'));
      if (row) return true;
    }
    return false;
  }
}
