import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import { BitcoinDeepaService } from '../bitcoindeepa/bitcoindeepa.service';
import { MemberWalletService } from '../member-wallet/member-wallet.service';
import { isAppAccountId, telegramIdOfMember } from '../user/member-id';
import { RedisService } from '../redis/redis.service';
import { CacheKeys } from '../redis/utils/cache-keys.util';
import type { User } from '../user/user.service';
import { errorMessage } from '../../common/error-message';
import { liveCeyPassLink } from '../ceypass/ceypass-state';
import { forgetImports } from '../ceypass/ceypass-import-records';
import { forgetRemovedLink, isRemovedLink } from '../ceypass/removed-link';
import { telegramWalletLabel } from '../member-wallet/member-wallet';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';

const WEB_ATTACHED_DM =
  "Your Telegram wallet was added to your Bitcoin Deepa web account. If this wasn't you, contact support.";

/** The bot's answer for a user it has no wallet for (user_balance.go) */
const NO_WALLET_MESSAGE = 'User not found or has no wallet';

/** How long the bot is given to say whether a Telegram wallet exists */
const WALLET_CHECK_TIMEOUT_MS = 2000;
/**
 * The Telegram wallet offers (offersFor): the bot is asked about every shared
 * Telegram account at once, and the answer waits at most this long for all
 */
const OFFER_CHECKS_MS = 3000;

/** A Telegram account a CeyPass account shares (scope `telegram`) */
/** What the bot has for a Telegram account (botWalletsOf) */
type BotWallet = 'none' | 'empty' | 'holds' | 'unknown';

export interface TelegramAccount {
  id: string;
  username: string | null;
}

/**
 * What a switchover did:
 * - kept_telegram: the Telegram member stays and now holds the link; the web
 *   member was retired into them
 * - moved_to_web: the link's member stays and now holds the Telegram
 *   account; the Telegram member was retired into them: sign in / carry on
 *   as `memberId`
 * - conflict: the two can't be joined safely (or something changed
 *   meanwhile): keep today's `ceypass_in_use`
 * - not_applicable: not this situation
 */
export type SwitchoverResult =
  | { kind: 'kept_telegram' | 'moved_to_web'; memberId: string }
  | { kind: 'conflict' | 'not_applicable' };

/**
 * What ties a member to a checked identity and to CeyPay's payouts: never
 * moved between members. With a finished KYC (KYC_UNFINISHED) they decide
 * which member is kept.
 */
const IDENTITY_TABLES = ['user_bank_account', 'sell_order'] as const;

/**
 * Payment records. They move to the member who is kept, each naming the
 * wallet it pays into. In this order: a webhook reads them the same way.
 */
const RECORD_TABLES = ['buy_order', 'subscription', 'transaction'] as const;

/** Who says the link is T's: T, connecting it from that session, or CeyPass */
interface ConnectedBy {
  byMember?: boolean;
  sessionId?: string;
}

/** Both members of a join, as read under its locks */
interface Pair {
  /** The Telegram member (no live CeyPass link) */
  t: User;
  /** The member holding the CeyPass link */
  w: User;
}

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
 * One person, two members: a Telegram member T (no live CeyPass link) turns
 * out to be the owner of CeyPass link L, but L belongs to another member W
 * (who joined with Sign in with CeyPass, maybe with another Telegram account).
 * They become one member with every wallet of both. Wallets are never merged
 * and no sats move: the bot names each wallet by itself (botUserOf), so a
 * `member_wallet` row can change member without the bot noticing.
 *
 * Who is kept:
 * - the one with identity data (a finished KYC, bank accounts, sales): those
 *   never move between members. Both have some → conflict (support joins
 *   them by hand);
 * - else W when W has another Telegram account, or chose to add T's
 *   (attachOffered);
 * - else the Telegram member, unless only W has payment records.
 * Two active plans → conflict too: a member has one plan at a time, and the
 * second could not be seen or cancelled.
 *
 * In one transaction that locks both rows and checks everything again: the
 * retired member's wallets and payment records (each naming its wallet) move
 * to the one kept, with the link or the Telegram ID; their app @username
 * moves when the one kept has none, their passkeys are deleted and their
 * sessions end.
 */
@Injectable()
export class CeyPassSwitchoverService {
  private readonly logger = new Logger(CeyPassSwitchoverService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly bitcoinDeepa: BitcoinDeepaService,
    private readonly memberWallets: MemberWalletService,
    private readonly telegramLogger: TelegramLoggerService,
    private readonly redis: RedisService,
  ) {}

  private get knex() {
    return this.knexService.knex;
  }

  /**
   * T (`telegramMemberId`) was refused link `linkId` because another member,
   * without Telegram, holds it. (One with another Telegram account:
   * attachTelegramWallet.) `byMember`: T is connecting CeyPass themselves,
   * not just named by CeyPass; from session `sessionId`, checked again under
   * the lock.
   */
  async resolve(
    telegramMemberId: string,
    linkId: string,
    options: ConnectedBy = {},
  ): Promise<SwitchoverResult> {
    const t = await this.member(this.knex, telegramMemberId);
    const w = await this.knex<User>('user')
      .where('ceypass_link_id', linkId)
      .whereNull('retired_at')
      .first();
    // T may hold a dead link (needs_reconnect): it is replaced like none
    if (
      !t ||
      !w ||
      !telegramIdOfMember(t) ||
      liveCeyPassLink(t) ||
      w.id === t.id
    ) {
      return { kind: 'not_applicable' };
    }
    if (telegramIdOfMember(w)) return { kind: 'conflict' };
    return this.join(t.id, w.id, linkId, options);
  }

  /**
   * "One CeyPass account, several Telegram accounts": T (`telegramMemberId`,
   * Telegram X, no live CeyPass link) was refused link `linkId` because
   * member M holds it, and M has another Telegram account. T is retired into
   * M and X becomes one of M's wallets, with whatever sats it holds: sign in
   * as M with that wallet. Null when it doesn't apply or can't be joined
   * (the caller keeps today's `ceypass_in_use` other_telegram).
   */
  async attachTelegramWallet(
    telegramMemberId: string,
    linkId: string,
    options: ConnectedBy = {},
  ): Promise<{ memberId: string } | null> {
    const t = await this.member(this.knex, telegramMemberId);
    const m = await this.knex<User>('user')
      .where('ceypass_link_id', linkId)
      .whereNull('retired_at')
      .first();
    if (
      !t ||
      !m ||
      !telegramIdOfMember(t) ||
      t.id === m.id ||
      liveCeyPassLink(t) ||
      // Without Telegram, M is a web member: resolve() joins those
      !telegramIdOfMember(m)
    ) {
      return null;
    }
    const joined = await this.join(t.id, m.id, linkId, options);
    return joined.kind === 'moved_to_web' ? { memberId: m.id } : null;
  }

  /**
   * Telegram accounts this member's CeyPass account shares (scope
   * `telegram`) that could become one of their wallets. Nothing is changed
   * here: the member is asked first, and `attachOffered` adds the one they
   * choose.
   * - already theirs: not offered;
   * - another member's (T) without a live CeyPass link: offered only when T
   *   holds nothing (isEmpty). One with sats, payments or identity data joins
   *   from its own Mini App launch or connect, which proves the Telegram
   *   account is theirs too, not only the CeyPass account;
   * - another member's that is linked to another CeyPass account, or that
   *   only holds this Telegram account as a second wallet: not offered;
   * - nobody's here: offered only when the bot has an empty wallet for it
   *   (they used the bot). One with sats, or one the bot didn't answer
   *   about, is listed in `inTelegram` instead: the web says "Open Telegram
   *   to add this wallet", and its own Mini App launch adds it (same reason
   *   as above). Without a bot wallet there is nothing to add, and nothing
   *   can make it: the bot only creates a Telegram wallet from that
   *   account's own Telegram login (/init). Their first Mini App launch
   *   adds it;
   * - one support took this CeyPass link off: never.
   * The bot is asked about every account at once (one overall limit).
   * `complete` is false when the bot didn't answer about one of them: it may
   * be missing only for now. Never throws for one account.
   */
  async offersFor(
    memberId: string,
    accounts: TelegramAccount[],
  ): Promise<{
    offers: TelegramAccount[];
    inTelegram: TelegramAccount[];
    complete: boolean;
  }> {
    const { wallets, complete } = await this.botWalletsOf(
      accounts.map((a) => a.id),
    );
    const offers: TelegramAccount[] = [];
    const inTelegram: TelegramAccount[] = [];
    for (const account of accounts) {
      try {
        const plan = await this.attachPlan(
          memberId,
          account,
          wallets.get(account.id) ?? 'unknown',
        );
        if (plan?.kind === 'in_telegram') inTelegram.push(account);
        else if (plan) offers.push(account);
      } catch (error) {
        this.logger.warn(
          `Telegram ${account.id} not offered to ${memberId}: ${errorMessage(error)}`,
        );
      }
    }
    return { offers, inTelegram, complete };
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
    const { wallets } = await this.botWalletsOf([account.id]);
    const plan = await this.attachPlan(
      memberId,
      account,
      wallets.get(account.id) ?? 'unknown',
    );
    if (!plan || plan.kind === 'in_telegram') return false;
    const attached =
      plan.kind === 'join'
        ? (
            await this.join(plan.memberId, memberId, plan.linkId, {
              onlyWeb: true,
            })
          ).kind === 'moved_to_web'
        : await this.attachBotWallet(memberId, account, plan.linkId);
    if (attached) {
      // This wallet can now be used from the web through CeyPass sign-in
      void this.telegramLogger.notifyTelegram(account.id, WEB_ATTACHED_DM);
    }
    return attached;
  }

  /**
   * What the bot has for each of these Telegram accounts, asked all at once:
   * `none` (no wallet), `empty` (a wallet of exactly 0 sats), `holds` (a
   * wallet with sats, or a balance it didn't give) or `unknown` (no answer,
   * or one later than OFFER_CHECKS_MS: missing from the map).
   * `complete`: the bot answered about every one in time.
   */
  private async botWalletsOf(
    telegramIds: string[],
  ): Promise<{ wallets: Map<string, BotWallet>; complete: boolean }> {
    const wallets = new Map<string, BotWallet>();
    let answered = 0;
    const checks = Promise.all(
      telegramIds.map(async (id) => {
        try {
          const balance = await this.bitcoinDeepa.getUserBalance(
            id,
            WALLET_CHECK_TIMEOUT_MS,
          );
          if (balance.unreachable) return;
          answered++;
          wallets.set(
            id,
            balance.success !== true
              ? 'none'
              : balance.balance === 0
                ? 'empty'
                : 'holds',
          );
        } catch {
          // No answer: unknown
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
      wallets: new Map(wallets),
      complete: answered === telegramIds.length,
    };
  }

  /**
   * How a linked Telegram account would become this member's wallet, or null
   * when it can't (offersFor). Reads only; `join` and `attachTelegram` check
   * again under their locks. `in_telegram`: not added from the web, but its
   * own Mini App launch (which Telegram signs) adds it.
   */
  private async attachPlan(
    memberId: string,
    account: TelegramAccount,
    botWallet: BotWallet,
  ): Promise<
    | { kind: 'join'; memberId: string; linkId: string }
    | { kind: 'bot'; linkId: string }
    | { kind: 'in_telegram' }
    | null
  > {
    const m = await this.member(this.knex, memberId);
    const linkId = m && liveCeyPassLink(m);
    if (!m || !linkId) return null;
    if (await isRemovedLink(this.knex, account.id, linkId)) return null;
    const held = await this.memberWallets.telegramWallet(account.id);
    if (held?.user_id === m.id) return null;
    const t = held
      ? await this.member(this.knex, held.user_id)
      : await this.telegramMember(account.id);
    if (t) {
      if (t.id === m.id || liveCeyPassLink(t)) return null;
      // CeyPass vouches for this Telegram account only: never for another
      // member who merely holds it as one of several wallets
      if (telegramIdOfMember(t) !== account.id) return null;
      if (await this.linkRemovedFrom(this.knex, t, linkId)) return null;
      const choice = await this.choose(this.knex, { t, w: m }, linkId, {
        onlyWeb: true,
      });
      if ('refused' in choice) return null;
      // Adding it here proves the CeyPass account, not that Telegram account:
      // one with sats or payments joins only from its own Mini App, or a
      // taken-over CeyPass would bring its owner's sats along. Unreadable
      // counts as not empty
      if (!(await this.isEmpty(t.id, WALLET_CHECK_TIMEOUT_MS))) return null;
      return { kind: 'join', memberId: t.id, linkId };
    }
    // Nobody here: only a wallet the bot has. As above, adding it from the
    // web proves the CeyPass account only: an empty one is added, one with
    // sats (or the bot didn't say) only from its own Mini App launch
    if (botWallet === 'none') return null;
    if (botWallet === 'empty') return { kind: 'bot', linkId };
    return { kind: 'in_telegram' };
  }

  /** A Telegram wallet nobody here holds (the bot has it) becomes theirs */
  private async attachBotWallet(
    memberId: string,
    account: TelegramAccount,
    linkId: string,
  ): Promise<boolean> {
    const m = await this.member(this.knex, memberId);
    if (!m) return false;
    const wallet = await this.memberWallets.attachTelegram(
      m.id,
      account.id,
      telegramWalletLabel(account.username),
      linkId,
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
   * Joins T (Telegram) and W (holds link `linkId`) into one member: see the
   * class comment for who is kept and what moves.
   *
   * T may hold a dead CeyPass link (needs_reconnect), even to another CeyPass
   * account than W's. The "same CeyPass account only" reconnect rule
   * (CeyPassAccountService.reconnectRule) keeps a member's data with the
   * CeyPass account it belongs to, so such a T is joined only when it has
   * nothing that rule protects (no identity data, no records, no sats in any
   * wallet). Only a live link to another account stops it altogether.
   */
  private async join(
    tId: string,
    wId: string,
    linkId: string,
    options: ConnectedBy & { onlyWeb?: boolean } = {},
  ): Promise<SwitchoverResult> {
    // W joined on the web: an older release may have made their app wallet on
    // the bot without our row for it. Asked before any lock is taken.
    const strayWallet = await this.strayAppWallet(wId);
    if (strayWallet === 'unknown') {
      this.logger.warn(
        `CeyPass link ${linkId}: the bot wallet of ${wId} is unreadable; not joined with ${tId} now`,
      );
      return { kind: 'conflict' };
    }
    if (await this.holdsSatsOfAnotherCeyPass(tId, linkId)) {
      return this.refuse(
        linkId,
        tId,
        wId,
        'the Telegram member has sats under another CeyPass',
      );
    }

    const result = await this.knex.transaction(
      async (trx): Promise<SwitchoverResult> => {
        await trx.raw("SET LOCAL lock_timeout = '5s'");
        // Both rows, in id order (no deadlock with another switchover)
        const locked = await trx<User>('user')
          .whereIn('id', [tId, wId])
          .orderBy('id')
          .forUpdate()
          .select('*');
        const t = locked.find((m) => m.id === tId);
        const w = locked.find((m) => m.id === wId);
        const tg = t ? telegramIdOfMember(t) : null;
        if (
          !t ||
          !w ||
          !tg ||
          t.retired_at ||
          w.retired_at ||
          liveCeyPassLink(t) ||
          w.ceypass_link_id !== linkId
        ) {
          return this.refuse(linkId, tId, wId, 'changed meanwhile');
        }
        if (options.sessionId) {
          const live = await trx('user_session')
            .where({ id: options.sessionId, user_id: t.id })
            .whereNull('revoked_at')
            .first<{ id: string } | undefined>('id');
          if (!live) return this.refuse(linkId, tId, wId, 'signed out');
        }
        const removed = await this.linkRemovedFrom(trx, t, linkId);
        const choice = await this.choose(trx, { t, w }, linkId, {
          ...options,
          keepTelegram: removed && options.byMember,
        });
        if ('refused' in choice) {
          return this.refuse(linkId, tId, wId, choice.refused);
        }
        const { keep } = choice;
        // Support took this link off T (a taken-over CeyPass account). When
        // T connects it again themselves, an account made with it meanwhile
        // may be retired into T (which ends its sessions and passkeys), but T
        // is never handed over to it
        if (removed && !(options.byMember && keep === 'telegram')) {
          return this.refuse(linkId, tId, wId, 'support removed this link');
        }
        const keeping = keep === 'telegram' ? t : w;
        const retiring = keep === 'telegram' ? w : t;

        // Their wallets exist as rows before anything names them
        if (strayWallet === 'found') {
          await this.memberWallets.addWeb(w.id, w.id, trx);
        }
        const primary = await this.memberWallets.primaryWalletOf(retiring, trx);
        for (const table of RECORD_TABLES) {
          // A record without a wallet means "the member's own": say which,
          // as that is about to be another member's
          if (primary) {
            await trx(table)
              .where('user_id', retiring.id)
              .whereNull('wallet_id')
              .update({ wallet_id: primary.id });
          }
          await trx(table)
            .where('user_id', retiring.id)
            .update({ user_id: keeping.id });
        }
        // Their inbox too (its pushes stop with their sessions below). A
        // notice the kept member already has for the same thing stays put:
        // (user_id, kind, source_id) is unique
        await trx.raw(
          `UPDATE notification n SET user_id = ?
            WHERE n.user_id = ?
              AND NOT EXISTS (
                SELECT 1 FROM notification k
                 WHERE k.user_id = ? AND k.kind = n.kind
                   AND k.source_id = n.source_id)`,
          [keeping.id, retiring.id, keeping.id],
        );
        // What CeyPass said about T's Telegram accounts was about another link
        await this.memberWallets.forgetCeyPassTelegram(t.id, trx);
        await forgetImports(trx, t.id);
        await this.memberWallets.moveAll(retiring.id, keeping.id, trx);
        // CeyPass named this Telegram account (a launch, an offer): removed
        // from CeyPass later, its Mini App must connect again. When T
        // connected by hand, CeyPass may never have heard of it
        if (!options.byMember) {
          await this.memberWallets.confirmCeyPassTelegram(keeping.id, tg, trx);
        }

        const now = new Date();
        // Unique columns are cleared on the retired row first. A dead link of
        // T's too: kept, that CeyPass account could never be used here again
        await trx('user')
          .where('id', retiring.id)
          .update({
            username: null,
            retired_at: now,
            retired_into: keeping.id,
            ceypass_link_id: null,
            ceypass_state: null,
            ...(keep === 'web' ? { telegram_id: null } : {}),
          });
        if (retiring.username && !keeping.username) {
          await trx('user')
            .where('id', keeping.id)
            .update({ username: retiring.username });
        }
        if (keep === 'telegram') {
          await trx('user')
            .where('id', keeping.id)
            .update({
              ceypass_link_id: linkId,
              // The link works (it was just used); only a hold goes with it
              ceypass_state: w.ceypass_state === 'on_hold' ? 'on_hold' : null,
            });
          if (options.byMember) await forgetRemovedLink(trx, tg, linkId);
        } else {
          if (!telegramIdOfMember(w)) {
            await this.giveTelegram(trx, w.id, {
              id: tg,
              username: t.tg_username ?? null,
            });
          }
          // It was just used (an offer only exists while it works)
          await trx('user')
            .where({ id: w.id, ceypass_state: 'needs_reconnect' })
            .update({ ceypass_state: null });
        }
        // The retired member's passkeys could still sign in to nothing
        await trx('user_passkey').where('user_id', retiring.id).del();
        // and they are signed out everywhere
        await trx('user_session')
          .where('user_id', retiring.id)
          .whereNull('revoked_at')
          .update({ revoked_at: now });
        this.logger.log(
          `CeyPass link ${linkId}: member ${retiring.id} (retired) joined into ${keeping.id}, with its wallets and payments`,
        );
        return {
          kind: keep === 'telegram' ? 'kept_telegram' : 'moved_to_web',
          memberId: keeping.id,
        };
      },
    );
    if ('memberId' in result) {
      await Promise.all([tId, wId].map((id) => this.clearMemberCaches(id)));
    }
    return result;
  }

  /**
   * T's own CeyPass link is dead and another one, and T has sats (or a wallet
   * we can't read): they wait for that CeyPass account (reconnectRule)
   */
  private async holdsSatsOfAnotherCeyPass(
    tId: string,
    linkId: string,
  ): Promise<boolean> {
    const t = await this.member(this.knex, tId);
    if (!t?.ceypass_link_id || t.ceypass_link_id === linkId) return false;
    return !(await this.isEmpty(tId, WALLET_CHECK_TIMEOUT_MS));
  }

  /** Support took this link off any Telegram account the member holds */
  private async linkRemovedFrom(
    db: Knex,
    member: User,
    linkId: string,
  ): Promise<boolean> {
    const own = telegramIdOfMember(member);
    const held = await db('member_wallet')
      .where({ user_id: member.id, kind: 'telegram' })
      .whereNull('closed_at')
      .select<{ telegram_id: string | null }[]>('telegram_id');
    for (const id of new Set([own, ...held.map((w) => w.telegram_id)])) {
      if (await isRemovedLink(db, id && String(id), linkId)) return true;
    }
    return false;
  }

  private refuse(
    linkId: string,
    tId: string,
    wId: string,
    why: string,
  ): SwitchoverResult {
    this.logger.warn(
      `CeyPass link ${linkId}: members ${tId} (Telegram) and ${wId} not joined (${why})`,
    );
    return { kind: 'conflict' };
  }

  /** Which of the two stays (class comment), or why they can't be joined */
  private async choose(
    db: Knex,
    { t, w }: Pair,
    linkId: string,
    options: { onlyWeb?: boolean; keepTelegram?: boolean },
  ): Promise<{ keep: 'telegram' | 'web' } | { refused: string }> {
    const tIdentity = await this.holdsIdentity(db, t);
    const wIdentity = await this.holdsIdentity(db, w);
    if (tIdentity && wIdentity) {
      return { refused: 'both have a KYC, bank accounts or sales' };
    }
    const tRecords = await this.holdsRecords(db, t);
    // An offer (attachPlan): checked again under the locks
    if (options.onlyWeb && tRecords) {
      return { refused: 'the Telegram member has payments' };
    }
    // Data under another CeyPass account, its link dead: that account's
    if (
      t.ceypass_link_id &&
      t.ceypass_link_id !== linkId &&
      (tIdentity || tRecords)
    ) {
      return { refused: 'the Telegram member belongs to another CeyPass' };
    }
    if (tIdentity && telegramIdOfMember(w)) {
      return { refused: 'both have Telegram, and this one has a KYC' };
    }
    const plans = await db('subscription')
      .whereIn('user_id', [t.id, w.id])
      .where('is_active', true)
      .distinct('user_id');
    if (plans.length > 1) return { refused: 'both have an active plan' };

    if (tIdentity) {
      // W is adding T's wallet from their own session: they stay who they are
      return options.onlyWeb
        ? { refused: 'the Telegram member has a KYC, bank accounts or sales' }
        : { keep: 'telegram' };
    }
    if (wIdentity || telegramIdOfMember(w) || options.onlyWeb) {
      return { keep: 'web' };
    }
    if (options.keepTelegram) return { keep: 'telegram' };
    return {
      keep: !tRecords && (await this.holdsRecords(db, w)) ? 'web' : 'telegram',
    };
  }

  /**
   * Whether the bot has an app wallet with sats for a web member we have no
   * web wallet row for (made by a release from before member_wallet)
   */
  private async strayAppWallet(
    memberId: string,
  ): Promise<'none' | 'found' | 'unknown'> {
    if (
      !isAppAccountId(memberId) ||
      (await this.memberWallets.webWalletOf(memberId))
    ) {
      return 'none';
    }
    const sats = await this.sats(memberId);
    if (sats === null) return 'unknown';
    return sats > 0 ? 'found' : 'none';
  }

  /**
   * Sats in the bot wallet named `botUserId`: 0 when the bot says it has no
   * such wallet, null when it can't be read (never taken for 0)
   */
  private async sats(
    botUserId: string,
    timeoutMs?: number,
  ): Promise<number | null> {
    try {
      const balance = await this.bitcoinDeepa.getUserBalance(
        botUserId,
        timeoutMs,
      );
      if (balance.success === true) {
        const sats = Number(balance.balance);
        return Number.isFinite(sats) ? sats : null;
      }
      return balance.message === NO_WALLET_MESSAGE ? 0 : null;
    } catch (error) {
      this.logger.warn(
        `Bot balance of ${botUserId} unreadable: ${errorMessage(error)}`,
      );
      return null;
    }
  }

  private async clearMemberCaches(memberId: string): Promise<void> {
    try {
      await this.redis.del(CacheKeys.user.subscription(memberId));
      await this.redis.del(CacheKeys.transaction.dcaSummary(memberId));
      await this.redis.del(CacheKeys.transaction.latest(memberId));
      for (const pattern of [
        CacheKeys.transaction.dcaSummaryWallets(memberId),
        CacheKeys.transaction.latestWallets(memberId),
        CacheKeys.patterns.userTransactionLists(memberId),
      ]) {
        await this.redis.delByPattern(pattern);
      }
    } catch (error) {
      // They expire by themselves within minutes
      this.logger.warn(
        `Caches of ${memberId} not cleared: ${errorMessage(error)}`,
      );
    }
  }

  private member(db: Knex, id: string): Promise<User | undefined> {
    return db<User>('user').where('id', id).whereNull('retired_at').first();
  }

  /**
   * Nothing would be left behind: no identity data, no payment records, and
   * 0 sats in every wallet of theirs. Only decides what the app offers
   * (`can_switch`). `balanceTimeoutMs`: a shorter wait for the bot (a
   * timeout = not empty)
   */
  async isEmpty(memberId: string, balanceTimeoutMs?: number): Promise<boolean> {
    const member = await this.member(this.knex, memberId);
    if (
      !member ||
      (await this.holdsIdentity(this.knex, member)) ||
      (await this.holdsRecords(this.knex, member))
    ) {
      return false;
    }
    const wallets = await this.memberWallets.walletsOf(member.id);
    const names = new Set([
      member.id,
      ...wallets.map((w) => this.memberWallets.botUserIdOf(w)),
    ]);
    const balances = await Promise.all(
      [...names].map((name) => this.sats(name, balanceTimeoutMs)),
    );
    return balances.every((sats) => sats === 0);
  }

  /** A finished KYC, a bank account or a sale */
  private async holdsIdentity(db: Knex, member: User): Promise<boolean> {
    if (member.kyc_status && !KYC_UNFINISHED.includes(member.kyc_status)) {
      return true;
    }
    return this.hasRows(db, IDENTITY_TABLES, member.id);
  }

  /** A plan, a checkout or a payment */
  private holdsRecords(db: Knex, member: User): Promise<boolean> {
    return this.hasRows(db, RECORD_TABLES, member.id);
  }

  private async hasRows(
    db: Knex,
    tables: readonly string[],
    memberId: string,
  ): Promise<boolean> {
    for (const table of tables) {
      const row = await db(table)
        .where('user_id', memberId)
        .first<{ one: number } | undefined>(db.raw('1 as one'));
      if (row) return true;
    }
    return false;
  }
}
