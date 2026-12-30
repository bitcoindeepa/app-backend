import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import {
  isAppAccountId,
  telegramIdOfMember,
  type MemberIds,
} from '../user/member-id';
import {
  botUserOf,
  walletLabel,
  walletNotFound,
  webOnly,
  type MemberWallet,
  type SelectedWallet,
} from './member-wallet';

/** What a request says about its session, to pick its wallet */
export interface WalletSession {
  id: string;
  sessionKind?: string;
  /** user_session.wallet_id: the Mini App's fixed wallet */
  walletId?: string | null;
}

/**
 * What a request does with the wallet it names (forRequest): `read` (a GET:
 * balance, history), `receive` (the target of a move) or `spend` (anything
 * else: sends, moves out, sells, checkouts, approvals). Unknown = `spend`.
 */
export type WalletUse = 'read' | 'receive' | 'spend';

/** The wallet of the member's own Telegram account, not of a second one */
const isOwnTelegram = (
  member: MemberIds,
  wallet: MemberWallet | undefined,
): boolean =>
  wallet?.kind === 'telegram' &&
  String(wallet.telegram_id) === telegramIdOfMember(member);

/** Reads and keeps `member_wallet` (member-wallet.ts) */
@Injectable()
export class MemberWalletService {
  private readonly logger = new Logger(MemberWalletService.name);

  constructor(private readonly knexService: KnexService) {}

  private db(trx?: Knex.Transaction): Knex {
    return trx ?? this.knexService.knex;
  }

  /** The member's open wallets, oldest first */
  walletsOf(userId: string, trx?: Knex.Transaction): Promise<MemberWallet[]> {
    return this.db(trx)<MemberWallet>('member_wallet')
      .where('user_id', userId)
      .whereNull('closed_at')
      .orderBy('created_at')
      .orderBy('id');
  }

  async walletById(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    return this.db(trx)<MemberWallet>('member_wallet').where('id', id).first();
  }

  /** One of this member's open wallets (never another member's) */
  async openWalletOf(
    userId: string,
    walletId: string,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    if (!UUID.test(walletId)) return undefined;
    return this.db(trx)<MemberWallet>('member_wallet')
      .where({ id: walletId, user_id: userId })
      .whereNull('closed_at')
      .first();
  }

  /** The open wallet of this Telegram account, whoever holds it */
  async telegramWallet(
    telegramId: string,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    return this.db(trx)<MemberWallet>('member_wallet')
      .where('telegram_id', telegramId)
      .whereNull('closed_at')
      .first();
  }

  /** How the bot names this wallet */
  botUserIdOf(wallet: MemberWallet): string {
    return botUserOf(wallet);
  }

  /** For the request (`user.wallet`) */
  selected(wallet: MemberWallet): SelectedWallet {
    return {
      id: wallet.id,
      kind: wallet.kind,
      label: walletLabel(wallet),
      botUserId: botUserOf(wallet),
    };
  }

  /**
   * The wallet a request works with (WalletGuard), `named` being the
   * request's X-Wallet-Id header:
   * - web: the named wallet, when it is one of the member's open wallets
   *   (else 404 wallet_not_found); without a header, the member's first
   *   open wallet (defaultWalletOf), or null: none yet (money actions answer
   *   409 wallet_required). Each tab names its own, so a pick in one tab
   *   never moves another.
   * - Mini App: the Telegram account it was opened from (the session's
   *   wallet), or, when the header names it, the member's web wallet, but
   *   only from the member's own Telegram account (mayUseWebWallet), and
   *   only to read it or move sats into it (`use`). Spending from the web
   *   wallet is web-only (400 web_only): the Mini App has no passkey
   *   approval, and a member who joined on the web may have got this
   *   Telegram account through a taken-over CeyPass. Another Telegram
   *   account's wallet is 404: that one is used from its own Mini App, or
   *   the web.
   * - a legacy JWT: the member's primary wallet; another is 400 web_only.
   * Undefined for an unknown member (the caller uses user.id, as before).
   */
  async forRequest(
    session: WalletSession,
    named?: string | null,
    use: WalletUse = 'spend',
  ): Promise<SelectedWallet | null | undefined> {
    const member = await this.knexService
      .knex<MemberIds>('user')
      .where('id', session.id)
      .whereNull('retired_at')
      .first('id', 'telegram_id');
    if (!member) return undefined;
    const wanted = named?.trim().toLowerCase() || null;
    if (session.sessionKind === 'web') {
      if (wanted) {
        const wallet = await this.openWalletOf(member.id, wanted);
        // Another member's wallet is as unknown as a made-up id
        if (!wallet) throw walletNotFound();
        return this.selected(wallet);
      }
      const wallet = await this.defaultWalletOf(member);
      return wallet ? this.selected(wallet) : null;
    }
    const own = await this.sessionWalletOf(member, session);
    if (wanted && wanted !== own?.id.toLowerCase()) {
      if (session.sessionKind !== 'miniapp') throw webOnly();
      const wallet = await this.openWalletOf(member.id, wanted);
      if (wallet?.kind !== 'web' || !isOwnTelegram(member, own)) {
        throw walletNotFound();
      }
      if (use === 'spend') throw spendOnTheWeb();
      return this.selected(wallet);
    }
    return own ? this.selected(own) : null;
  }

  /**
   * Whether this session may use the member's web wallet: on the web, and in
   * the Mini App of the member's own Telegram account. Not from a second one:
   * it came in through CeyPass, and the Mini App has no passkey approval, so
   * a taken-over CeyPass could empty the web wallet from there.
   */
  async mayUseWebWallet(session: WalletSession): Promise<boolean> {
    if (session.sessionKind !== 'miniapp') return true;
    const member = await this.knexService
      .knex<MemberIds>('user')
      .where('id', session.id)
      .whereNull('retired_at')
      .first('id', 'telegram_id');
    return (
      !!member &&
      isOwnTelegram(member, await this.sessionWalletOf(member, session))
    );
  }

  /**
   * Refuses spending from `wallet` (a route's own wallet, such as a sale's,
   * that WalletGuard didn't pick) where forRequest would refuse it: the web
   * passes (its passkey approval covers it), and so does the session's own
   * wallet. From the Mini App, the member's web wallet is web-only (400
   * web_only) and any other wallet is 404; a legacy JWT spends from its
   * primary wallet only (400 web_only). An unknown wallet or member changes
   * nothing, as there.
   */
  async assertMaySpendFrom(
    session: WalletSession,
    wallet: MemberWallet | undefined,
  ): Promise<void> {
    if (session.sessionKind === 'web' || !wallet) return;
    const member = await this.knexService
      .knex<MemberIds>('user')
      .where('id', session.id)
      .whereNull('retired_at')
      .first('id', 'telegram_id');
    if (!member) return;
    const own = await this.sessionWalletOf(member, session);
    if (own?.id === wallet.id) return;
    if (session.sessionKind !== 'miniapp') throw webOnly();
    if (wallet.kind === 'web' && isOwnTelegram(member, own)) {
      throw spendOnTheWeb();
    }
    throw walletNotFound();
  }

  /**
   * The wallet of a Mini App session (or a legacy JWT). A session without
   * one: from before wallets, or the bot didn't answer at launch. It is then
   * the member's primary wallet, unless that would pass their web wallet off
   * as their Telegram account's: none (409 wallet_required; the next launch
   * settles it).
   */
  private async sessionWalletOf(
    member: MemberIds,
    session: WalletSession,
  ): Promise<MemberWallet | undefined> {
    if (session.walletId) {
      const wallet = await this.openWalletOf(member.id, session.walletId);
      // Gone since (support removed that Telegram account): not another one
      return wallet;
    }
    const primary = await this.primaryWalletOf(member);
    if (session.sessionKind !== 'miniapp' || primary?.kind !== 'web') {
      return primary;
    }
    const tg = telegramIdOfMember(member);
    const own = tg ? await this.telegramWallet(tg) : undefined;
    return own?.user_id === member.id ? own : undefined;
  }

  /**
   * The wallet a sale collects from (its own, or the member's primary one for
   * a sale from before wallets), for the passkey approval sheet. Undefined
   * when the sale isn't this member's.
   */
  async walletOfSale(
    userId: string,
    orderId: string,
  ): Promise<MemberWallet | undefined> {
    if (!UUID.test(orderId)) return undefined;
    const order = await this.knexService
      .knex('sell_order')
      .where({ id: orderId, user_id: userId })
      .first<{ wallet_id: string | null } | undefined>('wallet_id');
    if (!order) return undefined;
    if (order.wallet_id) {
      const wallet = await this.walletById(order.wallet_id);
      return wallet?.user_id === userId ? wallet : undefined;
    }
    const member = await this.knexService
      .knex<MemberIds>('user')
      .where('id', userId)
      .first('id', 'telegram_id');
    return member ? this.primaryWalletOf(member) : undefined;
  }

  /**
   * A web request's wallet when it names none: the member's first open
   * wallet (oldest), else none. Never creates a web wallet (only POST
   * /wallets/web does).
   */
  async defaultWalletOf(
    member: MemberIds,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    const [first] = await this.walletsOf(member.id, trx);
    if (first) return first;
    // A Telegram member from before member_wallet: theirs is made here
    return telegramIdOfMember(member)
      ? this.primaryWalletOf(member, trx)
      : undefined;
  }

  /**
   * The wallet the backend has always used for this member (named by their
   * `user.id`): a web member's app wallet when they have one, else their
   * Telegram wallet, created here if missing (every Telegram member has a
   * bot wallet from /init). A web wallet is never created here: only POST
   * /wallets/web makes one (no wallet is ever made silently). Undefined
   * when there is none (or it is another live member's): callers then leave
   * `wallet_id` null, which means the member's own wallet, as before.
   */
  async primaryWalletOf(
    member: MemberIds,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    const db = this.db(trx);
    if (isAppAccountId(member.id)) {
      const web = await db<MemberWallet>('member_wallet')
        .where({ user_id: member.id, app_account_id: member.id })
        .whereNull('closed_at')
        .first();
      if (web) return web;
    }
    const tg = telegramIdOfMember(member);
    if (!tg) return undefined;
    const find = () =>
      db<MemberWallet>('member_wallet')
        .where({ user_id: member.id, telegram_id: tg })
        .whereNull('closed_at')
        .first();
    const found = await find();
    if (found) return found;
    await this.insertTelegram(member.id, tg, null, db);
    return find();
  }

  /**
   * The id of the member's primary wallet, for a new money record's
   * `wallet_id`; null when there is none (the record then means the member's
   * own wallet, as before)
   */
  async primaryWalletIdFor(
    userId: string,
    trx?: Knex.Transaction,
  ): Promise<string | null> {
    const member = await this.db(trx)<MemberIds>('user')
      .where('id', userId)
      .first('id', 'telegram_id');
    if (!member) return null;
    return (await this.primaryWalletOf(member, trx))?.id ?? null;
  }

  /**
   * Gives the member the wallet of this Telegram account (idempotent), and
   * refreshes its label. Undefined when another member holds it open: never
   * taken from them here (the caller retires that member first). A Telegram
   * account other than the member's own is only added through their CeyPass
   * link (`viaLink`), which must still be theirs at that moment.
   */
  async attachTelegram(
    userId: string,
    telegramId: string,
    label: string | null,
    viaLink?: string,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    const db = this.db(trx);
    await this.insertTelegram(userId, telegramId, label, db, viaLink);
    const wallet = await this.telegramWallet(telegramId, trx);
    if (!wallet || wallet.user_id !== userId) return undefined;
    if (label && wallet.label !== label) {
      await db('member_wallet').where('id', wallet.id).update({ label });
      wallet.label = label;
    }
    return wallet;
  }

  /** Adds the member's web wallet row for this app account ID (idempotent) */
  async addWeb(
    userId: string,
    appAccountId: string,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    const db = this.db(trx);
    await db.raw(
      `INSERT INTO member_wallet (user_id, kind, app_account_id)
       VALUES (?, 'web', ?)
       ON CONFLICT (app_account_id) DO NOTHING`,
      [userId, appAccountId],
    );
    return db<MemberWallet>('member_wallet')
      .where({ user_id: userId, app_account_id: appAccountId })
      .whereNull('closed_at')
      .first();
  }

  /**
   * Whether a wallet row of another member, open or closed, has this app
   * account ID: that bot wallet is theirs (a closed one may still hold
   * their sats), never this member's to use
   */
  async appAccountIdTaken(
    appAccountId: string,
    memberId: string,
  ): Promise<boolean> {
    const row = await this.knexService
      .knex('member_wallet')
      .where({ app_account_id: appAccountId })
      .whereNot('user_id', memberId)
      .first<{ id: string } | undefined>('id');
    return !!row;
  }

  /** Whether this app account ID is an open web wallet of ours */
  async isWebWallet(appAccountId: string): Promise<boolean> {
    const row = await this.knexService
      .knex('member_wallet')
      .where({ app_account_id: appAccountId })
      .whereNull('closed_at')
      .first<{ id: string } | undefined>('id');
    return !!row;
  }

  /** The member's open web wallet, if any */
  async webWalletOf(
    userId: string,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    return this.db(trx)<MemberWallet>('member_wallet')
      .where({ user_id: userId, kind: 'web' })
      .whereNull('closed_at')
      .orderBy('created_at')
      .first();
  }

  private async insertTelegram(
    userId: string,
    telegramId: string,
    label: string | null,
    db: Knex,
    viaLink?: string,
  ): Promise<void> {
    // Only for a live member whose Telegram account it is, or whose CeyPass
    // link named it: a login racing with the switchover that retires them, or
    // with support taking the link off, waits for its row lock here, then
    // adds nothing
    await db.raw(
      // One that isn't their own came in because CeyPass named it: marked so,
      // or removing it from CeyPass would go unnoticed (TelegramUnlinkService)
      `INSERT INTO member_wallet (user_id, kind, telegram_id, label, ceypass_telegram)
       SELECT id, 'telegram', ?, ?,
              (CASE WHEN telegram_id = ? OR (telegram_id IS NULL AND id = ?)
                    THEN NULL ELSE 'linked'
               END)::enum_member_wallet_ceypass_telegram
         FROM "user"
        WHERE id = ? AND retired_at IS NULL
          AND (telegram_id = ? OR (telegram_id IS NULL AND id = ?)
               OR (ceypass_link_id = ? AND NOT EXISTS (
                     SELECT 1 FROM ceypass_removed_link r
                      WHERE r.telegram_id = ? AND r.link_id = ?)))
          FOR SHARE
       ON CONFLICT (telegram_id) WHERE closed_at IS NULL DO NOTHING`,
      [
        telegramId,
        label,
        telegramId,
        telegramId,
        userId,
        telegramId,
        telegramId,
        viaLink ?? null,
        telegramId,
        viaLink ?? null,
      ],
    );
  }

  /** Keeps the member's wallet in step after a write to their Telegram ID */
  async syncMember(member: MemberIds, trx?: Knex.Transaction): Promise<void> {
    await this.primaryWalletOf(member, trx);
  }

  /**
   * A retired member's open wallets become the kept member's (switchover).
   * The bot names a wallet by itself, not by its member: nothing changes
   * there.
   */
  async moveAll(
    fromUserId: string,
    toUserId: string,
    trx: Knex.Transaction,
  ): Promise<void> {
    await trx('member_wallet')
      .where('user_id', fromUserId)
      .whereNull('closed_at')
      .update({ user_id: toUserId });
  }

  /**
   * Their CeyPass link changes (another one, or none): what CeyPass confirmed
   * about their Telegram accounts (`ceypass_telegram`) was about the old one.
   * Kept, it would lock their Mini App as "removed from your CeyPass".
   */
  async forgetCeyPassTelegram(
    userId: string,
    trx: Knex.Transaction,
  ): Promise<void> {
    await trx('member_wallet')
      .where('user_id', userId)
      .whereNotNull('ceypass_telegram')
      .update({ ceypass_telegram: null });
  }

  /** CeyPass named this Telegram account as theirs (TelegramUnlinkService) */
  async confirmCeyPassTelegram(
    userId: string,
    telegramId: string,
    trx: Knex.Transaction,
  ): Promise<void> {
    await trx('member_wallet')
      .where({ user_id: userId, kind: 'telegram', telegram_id: telegramId })
      .whereNull('closed_at')
      .update({ ceypass_telegram: 'linked' });
  }

  /**
   * Support took the member's CeyPass off (a taken-over account): Telegram
   * accounts other than their own came in through it, so they go. Their sats
   * stay in their own bot wallets. A plan paying into one pays into the
   * member's own wallet from now on. Returns the Telegram IDs removed.
   * `member` without a Telegram ID: every Telegram account goes.
   */
  async detachOtherTelegrams(
    member: MemberIds,
    trx: Knex.Transaction,
  ): Promise<string[]> {
    const own = telegramIdOfMember(member);
    const closed = await trx<MemberWallet>('member_wallet')
      .where({ user_id: member.id, kind: 'telegram' })
      .modify((q) => {
        if (own) void q.whereNot('telegram_id', own);
      })
      .whereNull('closed_at')
      .update({ closed_at: trx.fn.now() })
      .returning<{ id: string; telegram_id: string }[]>(['id', 'telegram_id']);
    if (closed.length === 0) return [];
    const primary = await this.primaryWalletOf(member, trx);
    const ids = closed.map((w) => w.id);
    await trx('subscription')
      .where('user_id', member.id)
      // Also one whose first charge is still being made
      .where((q) => {
        void q.where('is_active', true).orWhereNull('ended_at');
      })
      .whereIn('wallet_id', ids)
      .update({ wallet_id: primary?.id ?? null });
    // Paid, not delivered yet (also held ones). The memo stays, so a send
    // that did go out already is never made twice: the bot refuses it
    const due = await trx('transaction')
      .where({ user_id: member.id, settled: false })
      .whereIn('wallet_id', ids)
      .update({ wallet_id: primary?.id ?? null })
      .returning<{ payhere_pay_id: string; bot_send_id: string | null }[]>([
        'payhere_pay_id',
        'bot_send_id',
      ]);
    for (const { payhere_pay_id, bot_send_id } of due) {
      // Asked for before: the bot would still pay the removed account
      if (bot_send_id) {
        this.logger.warn(
          `Payment ${payhere_pay_id}: reject ${bot_send_id} in the bot, it pays a Telegram account support removed from ${member.id}; then reset its retries`,
        );
      }
    }
    // A checkout opened for it, not paid yet
    await trx('buy_order')
      .where('user_id', member.id)
      .whereIn('wallet_id', ids)
      .whereNotExists((q) => {
        void q
          .from('transaction as t')
          .select(trx.raw('1'))
          .whereRaw('t.payhere_order_id = buy_order.order_id');
      })
      .update({ wallet_id: primary?.id ?? null });
    return closed.map((w) => String(w.telegram_id));
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 400 web_only: the Mini App named the web wallet to spend from it */
const spendOnTheWeb = () =>
  new BadRequestException({
    code: 'web_only',
    message: 'Spend from your web wallet on the web.',
  });
