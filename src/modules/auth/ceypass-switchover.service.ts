import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import { BitcoinDeepaService } from '../bitcoindeepa/bitcoindeepa.service';
import { MemberWalletService } from '../member-wallet/member-wallet.service';
import { telegramIdOfMember } from '../user/member-id';
import type { User } from '../user/user.service';
import { errorMessage } from '../../common/error-message';
import { liveCeyPassLink } from '../ceypass/ceypass-state';
import { telegramWalletLabel } from '../member-wallet/member-wallet';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';

const WEB_ATTACHED_DM =
  "Your Telegram wallet was added to your Bitcoin Deepa web account. If this wasn't you, contact support.";

/** How long the bot is given to say whether a Telegram wallet exists */
const WALLET_CHECK_TIMEOUT_MS = 2000;
/**
 * The Telegram wallet offers (offersFor): the bot is asked about every shared
 * Telegram account at once, and the answer waits at most this long for all
 */
const OFFER_CHECKS_MS = 3000;

/** A Telegram account a CeyPass account shares (scope `telegram`) */
export interface TelegramAccount {
  id: string;
  username: string | null;
}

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
 *   ended) and the caller continues as W (that Telegram wallet becomes one
 *   of W's at W's Mini App login, which has the initData /init needs)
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
    private readonly telegramLogger: TelegramLoggerService,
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
      // one kept keeps its own; when it took T's Telegram ID, that Telegram
      // wallet becomes another of its wallets at its next Mini App launch
      // (wallets are kept apart, never joined on the bot).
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

  /**
   * "One CeyPass account, several Telegram accounts" at Mini App launch: T
   * (`telegramMemberId`, Telegram X, no live CeyPass link) was refused link
   * `linkId` because member M holds it, and M has another Telegram account.
   * When T holds nothing, T is retired into M and X becomes one of M's
   * wallets: sign in as M with that wallet. Null when it doesn't apply or
   * T holds data (the caller keeps today's `ceypass_in_use` other_telegram).
   */
  async attachTelegramWallet(
    telegramMemberId: string,
    linkId: string,
  ): Promise<{ memberId: string } | null> {
    const t = await this.member(this.knex, telegramMemberId);
    const m = await this.knex<User>('user')
      .where('ceypass_link_id', linkId)
      .whereNull('retired_at')
      .first();
    const tg = t ? telegramIdOfMember(t) : null;
    if (
      !t ||
      !m ||
      !tg ||
      t.id === m.id ||
      liveCeyPassLink(t) ||
      // Without Telegram, M is a web member: resolve() folds those
      !telegramIdOfMember(m)
    ) {
      return null;
    }
    if (!(await this.isEmpty(t.id))) {
      this.logger.warn(
        `CeyPass link ${linkId}: Telegram ${tg} is member ${t.id}, who holds data; not attached to ${m.id}`,
      );
      return null;
    }
    const done = await this.retireInto(t.id, m.id, tg, linkId);
    return done ? { memberId: m.id } : null;
  }

  /**
   * Telegram accounts this member's CeyPass account shares (scope
   * `telegram`) that could become one of their wallets without losing
   * anything. Nothing is changed here: the member is asked first, and
   * `attachOffered` adds the one they choose.
   * - already theirs: not offered;
   * - another member's (T) that holds nothing and has no live CeyPass link of
   *   its own: offered (adding it retires T into this member, as at Mini App
   *   launch);
   * - another member's that holds data, or is linked to another CeyPass
   *   account: not offered (never merged here);
   * - nobody's here: offered only when the bot has a wallet for it (they
   *   used the bot). Without one there is nothing to add, and nothing can
   *   make it: the bot only creates a Telegram wallet from that account's
   *   own Telegram login (/init). Their first Mini App launch adds it.
   * The bot is asked about every account at once (one overall limit).
   * `complete` is false when the bot didn't answer about one of them: it may
   * be missing only for now. Never throws for one account.
   */
  async offersFor(
    memberId: string,
    accounts: TelegramAccount[],
  ): Promise<{ offers: TelegramAccount[]; complete: boolean }> {
    const { found: botWallets, complete } = await this.botWalletsOf(
      accounts.map((a) => a.id),
    );
    const offers: TelegramAccount[] = [];
    for (const account of accounts) {
      try {
        const plan = await this.attachPlan(
          memberId,
          account,
          botWallets.has(account.id),
        );
        if (plan) offers.push(account);
      } catch (error) {
        this.logger.warn(
          `Telegram ${account.id} not offered to ${memberId}: ${errorMessage(error)}`,
        );
      }
    }
    return { offers, complete };
  }

  /**
   * The member chose to add one of their offers (offersFor): the same
   * checks again (anything may have changed since), then it becomes one of
   * their wallets and its owner hears about it. False when it can no longer
   * be added.
   */
  async attachOffered(
    memberId: string,
    account: TelegramAccount,
  ): Promise<boolean> {
    const { found } = await this.botWalletsOf([account.id]);
    const plan = await this.attachPlan(
      memberId,
      account,
      found.has(account.id),
    );
    if (!plan) return false;
    const attached =
      plan.kind === 'retire'
        ? await this.retireInto(plan.memberId, memberId, account.id)
        : await this.attachBotWallet(memberId, account);
    if (attached) {
      // This wallet can now be used from the web through CeyPass sign-in
      void this.telegramLogger.notifyTelegram(account.id, WEB_ATTACHED_DM);
    }
    return attached;
  }

  /**
   * Which of these Telegram accounts the bot has a wallet for, asked all at
   * once. An answer later than OFFER_CHECKS_MS (or none) counts as no
   * wallet: that account is attached at its first Mini App launch instead.
   * `complete`: the bot answered about every one in time.
   */
  private async botWalletsOf(
    telegramIds: string[],
  ): Promise<{ found: Set<string>; complete: boolean }> {
    const found = new Set<string>();
    let answered = 0;
    const checks = Promise.all(
      telegramIds.map(async (id) => {
        try {
          const balance = await this.bitcoinDeepa.getUserBalance(
            id,
            WALLET_CHECK_TIMEOUT_MS,
          );
          if (balance.success === true) found.add(id);
          if (!balance.unreachable) answered++;
        } catch {
          // No answer: no wallet
        }
      }),
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      checks,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, OFFER_CHECKS_MS);
      }),
    ]);
    clearTimeout(timer);
    // A copy: answers arriving after the limit change nothing
    return {
      found: new Set(found),
      complete: answered === telegramIds.length,
    };
  }

  /**
   * How a linked Telegram account would become this member's wallet, or null
   * when it can't without losing anything (offersFor). Reads only.
   */
  private async attachPlan(
    memberId: string,
    account: TelegramAccount,
    botHasWallet: boolean,
  ): Promise<{ kind: 'retire'; memberId: string } | { kind: 'bot' } | null> {
    const m = await this.member(this.knex, memberId);
    if (!m) return null;
    const held = await this.memberWallets.telegramWallet(account.id);
    if (held?.user_id === m.id) return null;
    const t = held
      ? await this.member(this.knex, held.user_id)
      : await this.telegramMember(account.id);
    if (t) {
      if (t.id === m.id || liveCeyPassLink(t)) return null;
      if (!(await this.isEmpty(t.id))) return null;
      return { kind: 'retire', memberId: t.id };
    }
    // Nobody here: only a wallet the bot has (a 404 / no answer = none)
    return botHasWallet ? { kind: 'bot' } : null;
  }

  /** A Telegram wallet nobody here holds (the bot has it) becomes theirs */
  private async attachBotWallet(
    memberId: string,
    account: TelegramAccount,
  ): Promise<boolean> {
    const m = await this.member(this.knex, memberId);
    if (!m) return false;
    const wallet = await this.memberWallets.attachTelegram(
      m.id,
      account.id,
      telegramWalletLabel(account.username),
    );
    if (!wallet) return false;
    if (!telegramIdOfMember(m))
      await this.giveTelegram(this.knex, m.id, account);
    this.logger.log(
      `Telegram wallet ${account.id} attached to ${m.id} (CeyPass)`,
    );
    return true;
  }

  /** The live member with this Telegram ID (UserService.findTelegramMember) */
  private telegramMember(telegramId: string): Promise<User | undefined> {
    return this.knex<User>('user')
      .whereNull('retired_at')
      .where((w) => {
        void w.where('telegram_id', telegramId).orWhere((q) => {
          void q.where('id', telegramId).whereNull('telegram_id');
        });
      })
      .orderByRaw('(telegram_id IS NULL)')
      .first();
  }

  /** A member without Telegram takes this one as theirs (DMs, @username sends) */
  private async giveTelegram(
    db: Knex,
    memberId: string,
    account: { id: string; username: string | null },
  ): Promise<void> {
    await db('user').where('id', memberId).whereNull('telegram_id').update({
      telegram_id: account.id,
      tg_username: account.username,
      telegram_question: null,
    });
  }

  /**
   * T (holding nothing, Telegram `tg`) is retired into M, and Telegram `tg`
   * becomes one of M's wallets, in one transaction that locks both rows and
   * checks again that nothing changed and T still holds nothing (its sats
   * were read before). `linkId`: M must still hold that CeyPass link.
   *
   * T may hold a dead CeyPass link (needs_reconnect), even to another CeyPass
   * account than M's. That doesn't stop it: the "same CeyPass account only"
   * reconnect rule (CeyPassAccountService.reconnectRule) keeps a member's
   * data with the CeyPass account it belongs to, and T has none (checked
   * again here, under the lock). Refusing would only strand that Telegram
   * account. Only a live link to another account (liveCeyPassLink) stops it.
   */
  private async retireInto(
    tId: string,
    mId: string,
    tg: string,
    linkId?: string,
  ): Promise<boolean> {
    const done = await this.knex.transaction(async (trx) => {
      await trx.raw("SET LOCAL lock_timeout = '5s'");
      const locked = await trx<User>('user')
        .whereIn('id', [tId, mId])
        .orderBy('id')
        .forUpdate()
        .select('*');
      const lt = locked.find((u) => u.id === tId);
      const lm = locked.find((u) => u.id === mId);
      const unchanged =
        lt &&
        lm &&
        !lt.retired_at &&
        !lm.retired_at &&
        !liveCeyPassLink(lt) &&
        telegramIdOfMember(lt) === tg &&
        (!linkId || lm.ceypass_link_id === linkId);
      if (!unchanged) return false;
      if (await this.holdsData(trx, lt)) return false;

      const now = new Date();
      await trx('user').where('id', lt.id).update({
        telegram_id: null,
        retired_at: now,
        retired_into: lm.id,
      });
      if (lt.username) {
        await trx('user').where('id', lt.id).update({ username: null });
        if (!lm.username) {
          await trx('user')
            .where('id', lm.id)
            .update({ username: lt.username });
        }
      }
      await this.memberWallets.closeAll(lt.id, trx);
      const wallet = await this.memberWallets.attachTelegram(
        lm.id,
        tg,
        telegramWalletLabel(lt.tg_username),
        trx,
      );
      if (!wallet) throw new Error(`Telegram wallet ${tg} still held`);
      if (!telegramIdOfMember(lm)) {
        await this.giveTelegram(trx, lm.id, {
          id: tg,
          username: lt.tg_username ?? null,
        });
      }
      await trx('user_passkey').where('user_id', lt.id).del();
      await trx('user_session')
        .where('user_id', lt.id)
        .whereNull('revoked_at')
        .update({ revoked_at: now });
      return true;
    });
    if (done) {
      this.logger.log(
        `Telegram ${tg}: member ${tId} (retired) attached to ${mId} as a wallet`,
      );
    } else {
      this.logger.warn(
        `Telegram ${tg}: ${tId} not attached to ${mId} (changed meanwhile)`,
      );
    }
    return done;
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
