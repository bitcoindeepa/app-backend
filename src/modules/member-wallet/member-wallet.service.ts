import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import {
  isAppAccountId,
  telegramIdOfMember,
  type MemberIds,
} from '../user/member-id';
import {
  botUserOf,
  claimedWalletId,
  walletLabel,
  walletMismatch,
  type MemberWallet,
  type SelectedWallet,
} from './member-wallet';

/** What a request says about its session, to pick its wallet */
export interface WalletSession {
  id: string;
  /** user_session.id (real sessions only) */
  sessionId?: string;
  sessionKind?: string;
  /** user_session.wallet_id (real sessions only) */
  walletId?: string | null;
}

/** Reads and keeps `member_wallet` (member-wallet.ts) */
@Injectable()
export class MemberWalletService {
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
   * The wallet a request works with:
   * - the session's (`wallet_id`), when it is still one of the member's open
   *   wallets;
   * - else, on the web, the default (defaultWalletOf), or null: none yet
   *   (money actions answer 409 wallet_required);
   * - else (a Mini App session from before wallet_id, a legacy JWT) the
   *   member's primary wallet, as before.
   * Undefined for an unknown member (the caller uses user.id, as before).
   */
  async selectedFor(
    session: WalletSession,
  ): Promise<SelectedWallet | null | undefined> {
    const member = await this.knexService
      .knex<MemberIds>('user')
      .where('id', session.id)
      .first('id', 'telegram_id');
    if (!member) return undefined;
    if (session.walletId) {
      const chosen = await this.openWalletOf(member.id, session.walletId);
      if (chosen) return this.selected(chosen);
    }
    if (session.sessionKind === 'web') {
      const wallet = await this.defaultWalletOf(member);
      if (!wallet) return null;
      // Kept on the session: the default follows the Mini App (last_used_at),
      // so worked out again it would move this web session whenever another
      // Telegram account opened the Mini App. Only the switcher changes it.
      if (session.sessionId) await this.keepOnSession(session, wallet.id);
      return this.selected(wallet);
    }
    const primary = await this.primaryWalletOf(member);
    return primary ? this.selected(primary) : undefined;
  }

  /**
   * Writes the web session's default wallet, unless the session picked
   * another one meanwhile (a switch in another tab wins)
   */
  private async keepOnSession(
    session: WalletSession,
    walletId: string,
  ): Promise<void> {
    await this.knexService
      .knex('user_session')
      .where({ id: session.sessionId })
      .where((q) => {
        if (session.walletId) {
          void q.where('wallet_id', session.walletId).orWhereNull('wallet_id');
        } else {
          void q.whereNull('wallet_id');
        }
      })
      .update({ wallet_id: walletId });
  }

  /**
   * A money request names the wallet its screen shows (`wallet_id`). The
   * selected wallet is the session's, and every tab of a browser shares the
   * session, so a switch in one tab must not move money from a wallet another
   * tab isn't showing. 409 wallet_mismatch when the request names another
   * wallet, or (web, member with several wallets) names none. Passes when
   * the request's wallet is unresolved (the mock user, a legacy JWT) or none
   * yet (the route answers wallet_required). A Mini App session's wallet is
   * fixed, so it may leave `wallet_id` out.
   */
  async assertClaim(
    user: {
      id: string;
      sessionKind?: string;
      wallet?: SelectedWallet | null;
    },
    claimed: unknown,
  ): Promise<void> {
    const wallet = user.wallet;
    if (!wallet) return;
    const named = claimedWalletId(claimed);
    if (named) {
      if (named !== wallet.id.toLowerCase()) throw walletMismatch();
      return;
    }
    if (user.sessionKind !== 'web') return;
    if ((await this.walletsOf(user.id)).length > 1) throw walletMismatch();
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
   * The web's wallet when the member hasn't chosen one: their most recently
   * used Telegram wallet (opened in the Mini App), else their web wallet,
   * else none. Never creates a web wallet (only POST /wallets/web does).
   */
  async defaultWalletOf(
    member: MemberIds,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    const wallets = await this.walletsOf(member.id, trx);
    const telegram = wallets
      .filter((w) => w.kind === 'telegram')
      .sort(
        (a, b) =>
          time(b.last_used_at) - time(a.last_used_at) ||
          time(b.created_at) - time(a.created_at),
      );
    if (telegram[0]) return telegram[0];
    const web = wallets.find((w) => w.kind === 'web');
    if (web) return web;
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
   * taken from them here (the caller retires that member first).
   */
  async attachTelegram(
    userId: string,
    telegramId: string,
    label: string | null,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    const db = this.db(trx);
    await this.insertTelegram(userId, telegramId, label, db);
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

  /** Opened in the Mini App just now: the web's default follows it */
  async touch(walletId: string): Promise<void> {
    await this.knexService
      .knex('member_wallet')
      .where('id', walletId)
      .update({ last_used_at: new Date() });
  }

  private async insertTelegram(
    userId: string,
    telegramId: string,
    label: string | null,
    db: Knex,
  ): Promise<void> {
    await db.raw(
      `INSERT INTO member_wallet (user_id, kind, telegram_id, label)
       VALUES (?, 'telegram', ?, ?)
       ON CONFLICT (telegram_id) WHERE closed_at IS NULL DO NOTHING`,
      [userId, telegramId, label],
    );
  }

  /** Keeps the member's wallet in step after a write to their Telegram ID */
  async syncMember(member: MemberIds, trx?: Knex.Transaction): Promise<void> {
    await this.primaryWalletOf(member, trx);
  }

  /** A retired member's wallets are closed (switchover) */
  async closeAll(userId: string, trx: Knex.Transaction): Promise<void> {
    await trx('member_wallet')
      .where('user_id', userId)
      .whereNull('closed_at')
      .update({ closed_at: trx.fn.now() });
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const time = (value: Date | string | null | undefined): number =>
  value ? new Date(value).getTime() : 0;
