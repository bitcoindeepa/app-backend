import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import type { MemberIds } from '../user/member-id';
import {
  botUserOf,
  primaryWalletKey,
  type MemberWallet,
} from './member-wallet';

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

  /** How the bot names this wallet */
  botUserIdOf(wallet: MemberWallet): string {
    return botUserOf(wallet);
  }

  /**
   * The wallet the backend has always used for this member (named by their
   * `user.id`), created if they have none yet. Undefined when it can't be
   * theirs (another live member's Telegram wallet, or a member with no
   * Telegram and no app account ID): callers then leave `wallet_id` null,
   * which means the member's own wallet, as before.
   */
  async primaryWalletOf(
    member: MemberIds,
    trx?: Knex.Transaction,
  ): Promise<MemberWallet | undefined> {
    const key = primaryWalletKey(member);
    if (!key) return undefined;
    const db = this.db(trx);
    const find = () =>
      key.kind === 'web'
        ? db<MemberWallet>('member_wallet')
            .where({ user_id: member.id, app_account_id: key.app_account_id })
            .whereNull('closed_at')
            .first()
        : db<MemberWallet>('member_wallet')
            .where({ user_id: member.id, telegram_id: key.telegram_id })
            .whereNull('closed_at')
            .first();
    const found = await find();
    if (found) return found;
    await this.ensure(member.id, key, db);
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
   * Adds the member's wallet if it isn't there (idempotent; a wallet already
   * open for this Telegram ID or account ID is left alone)
   */
  private async ensure(
    userId: string,
    key: NonNullable<ReturnType<typeof primaryWalletKey>>,
    db: Knex,
  ): Promise<void> {
    if (key.kind === 'web') {
      await db.raw(
        `INSERT INTO member_wallet (user_id, kind, app_account_id)
         VALUES (?, 'web', ?)
         ON CONFLICT (app_account_id) DO NOTHING`,
        [userId, key.app_account_id],
      );
      return;
    }
    await db.raw(
      `INSERT INTO member_wallet (user_id, kind, telegram_id)
       VALUES (?, 'telegram', ?)
       ON CONFLICT (telegram_id) WHERE closed_at IS NULL DO NOTHING`,
      [userId, key.telegram_id],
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
