import { Injectable, Logger } from '@nestjs/common';
import { KnexService } from '../knex/knex.service';
import { formatLkr, toMoney, type Numeric } from '../../common/money';
import { errorMessage } from '../../common/error-message';
import { PushService } from './push.service';
import { KycStatus } from '../user/enums/kyc-status.enum';
import type {
  NotificationCategory,
  NotificationRow,
} from './notification.types';

export interface NotifyInput {
  kind: string;
  category: NotificationCategory;
  /** What it is about; with kind, the idempotency key */
  sourceId: string;
  title: string;
  body: string;
  /** App path opened on tap */
  url: string;
}

export interface NotificationView {
  id: string;
  kind: string;
  category: NotificationCategory;
  title: string;
  body: string;
  url: string;
  read: boolean;
  createdAt: Date;
}

export interface NotificationPage {
  items: NotificationView[];
  unread: number;
  /** Pass as `before` for the next page; null on the last one */
  next: string | null;
}

const ACTIVITY_URL = '/dashboard/activity';
const PROFILE_URL = '/dashboard/profile';
const sellUrl = (id: string) => `/dashboard/sell/${id}`;

const lkr = (value: Numeric) => `LKR ${formatLkr(value)}`;
const satsText = (value: Numeric) =>
  `${toMoney(value).integerValue().toNumber().toLocaleString('en-US')} sats`;
/** "••1234" */
const lastDigits = (account: string | null | undefined) => {
  const digits = (account ?? '').replace(/\D/g, '');
  return digits ? `••${digits.slice(-4)}` : '';
};

/**
 * The member's in-app inbox and the events that feed it (like CeyFi's
 * CeyfiInboxService). Every member-facing event writes one `notification`
 * row, then pushes it to the member's devices. The row is idempotent on
 * (member, kind, source), so a retried webhook or a second settlement path
 * never notifies twice. One method per event, so the hook sites stay one line
 * and the wording lives in one file.
 *
 * Contract: call after the change that caused it is committed; nothing here
 * throws, so a notification can never break a settlement, webhook or payout.
 * Telegram DMs (TelegramLoggerService.notifyUser) are sent as before; push
 * adds the web/PWA app, including members who joined without Telegram.
 */
@Injectable()
export class InboxService {
  private readonly logger = new Logger(InboxService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly push: PushService,
  ) {}

  private get knex() {
    return this.knexService.knex;
  }

  // ── Core ──────────────────────────────────────────────────────────────────

  /** Write the inbox row and push it. Never throws. False when it already existed. */
  async notify(userId: string, input: NotifyInput): Promise<boolean> {
    try {
      const rows: { id: string }[] = await this.knex('notification')
        .insert({
          user_id: userId,
          kind: input.kind,
          category: input.category,
          source_id: input.sourceId,
          title: input.title,
          body: input.body,
          url: input.url,
        })
        .onConflict(['user_id', 'kind', 'source_id'])
        .ignore()
        .returning('id');
      if (!rows.length) return false;
      await this.push.sendToUser(userId, {
        id: rows[0].id,
        kind: input.kind,
        category: input.category,
        title: input.title,
        body: input.body,
        url: input.url,
        tag: `${input.kind}:${input.sourceId}`,
      });
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to notify ${input.kind} (${input.sourceId}) to user ${userId}: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  /** Lookups can fail too, and must not throw into the caller */
  private async safe(label: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.logger.error(
        `Failed to build the ${label} notification: ${errorMessage(error)}`,
      );
    }
  }

  // ── Inbox API ─────────────────────────────────────────────────────────────

  async list(
    userId: string,
    before: string | undefined,
    limit: number,
  ): Promise<NotificationPage> {
    const q = this.knex<NotificationRow>('notification')
      .where({ user_id: userId })
      .orderBy([
        { column: 'created_at', order: 'desc' },
        { column: 'id', order: 'desc' },
      ])
      .limit(limit + 1);
    if (before) {
      // Keyset on (created_at, id) read from the row itself: no precision lost through JS dates
      void q.whereRaw(
        '(created_at, id) < (select created_at, id from notification where id = ? and user_id = ?)',
        [before, userId],
      );
    }
    const [rows, unread] = await Promise.all([q, this.unreadCount(userId)]);
    const items = rows.slice(0, limit);
    return {
      items: items.map((r) => ({
        id: r.id,
        kind: r.kind,
        category: r.category,
        title: r.title,
        body: r.body,
        url: r.url,
        read: !!r.read_at,
        createdAt: r.created_at,
      })),
      unread,
      next: rows.length > limit ? items[items.length - 1].id : null,
    };
  }

  async unreadCount(userId: string): Promise<number> {
    const row = await this.knex('notification')
      .where({ user_id: userId })
      .whereNull('read_at')
      .count<{ count: string }[]>('id as count')
      .first();
    return Number(row?.count ?? 0);
  }

  /** Mark some (or, with no ids, all) of the member's notifications read. Returns the unread count left. */
  async markRead(userId: string, ids?: string[]): Promise<{ unread: number }> {
    const q = this.knex('notification')
      .where({ user_id: userId })
      .whereNull('read_at');
    if (ids?.length) void q.whereIn('id', ids);
    await q.update({ read_at: this.knex.fn.now() });
    return { unread: await this.unreadCount(userId) };
  }

  // ── Money: buys ───────────────────────────────────────────────────────────

  /** The sats of a one-time buy or a DCA payment reached the member's wallet */
  async buySettled(payherePayId: string): Promise<void> {
    await this.safe('buy settled', async () => {
      const t = (await this.knex('transaction as t')
        .leftJoin('subscription as s', 's.payhere_sub_id', 't.payhere_sub_id')
        .leftJoin('package as p', 'p.id', 's.package_id')
        .where('t.payhere_pay_id', payherePayId)
        .first(
          't.payhere_pay_id',
          't.kind',
          't.status',
          't.satoshis_purchased',
          't.gross_amount',
          this.knex.raw('coalesce(t.user_id, s.user_id) as user_id'),
          'p.frequency',
        )) as
        | {
            payhere_pay_id: string;
            kind: 'ONE_TIME' | 'RECURRING';
            status: string;
            satoshis_purchased: string | number | null;
            gross_amount: string | number | null;
            user_id: string | null;
            frequency: string | null;
          }
        | undefined;
      if (!t?.user_id || t.status !== 'SUCCESS' || !t.satoshis_purchased)
        return;
      const paid = t.gross_amount != null ? ` for ${lkr(t.gross_amount)}` : '';
      const recurring = t.kind === 'RECURRING';
      const plan =
        t.frequency === 'weekly'
          ? 'weekly '
          : t.frequency === 'monthly'
            ? 'monthly '
            : '';
      await this.notify(t.user_id, {
        kind: recurring ? 'DCA_SETTLED' : 'BUY_SETTLED',
        category: 'MONEY',
        sourceId: t.payhere_pay_id,
        title: recurring ? `Your ${plan}sats are in` : 'Bitcoin bought',
        body: `${satsText(t.satoshis_purchased)}${paid} ${
          recurring ? 'were added to' : 'are now in'
        } your wallet.`,
        url: ACTIVITY_URL,
      });
    });
  }

  // ── Money: sales ──────────────────────────────────────────────────────────

  async sellCompleted(order: {
    id: string;
    user_id: string;
    amount_lkr: Numeric;
    bank_name?: string | null;
    account_number?: string | null;
  }): Promise<void> {
    await this.safe('sale completed', () => {
      const bank = [order.bank_name, lastDigits(order.account_number)]
        .filter(Boolean)
        .join(' ');
      return this.notify(order.user_id, {
        kind: 'SELL_COMPLETED',
        category: 'MONEY',
        sourceId: order.id,
        title: 'Rupees sent to your bank',
        body: `${lkr(order.amount_lkr)} was sent to ${bank || 'your bank account'}.`,
        url: sellUrl(order.id),
      });
    });
  }

  async sellRefunded(order: {
    id: string;
    user_id: string;
    sats: Numeric;
  }): Promise<void> {
    await this.safe('sale refunded', () =>
      this.notify(order.user_id, {
        kind: 'SELL_REFUNDED',
        category: 'MONEY',
        sourceId: order.id,
        title: 'Sale cancelled',
        body: `We couldn't pay out your sale, so ${satsText(order.sats)} were returned to your wallet.`,
        url: sellUrl(order.id),
      }),
    );
  }

  // ── Account ───────────────────────────────────────────────────────────────

  /** A new identity verification result (only on a change of status) */
  async kycResult(
    userId: string,
    status: KycStatus.APPROVED | KycStatus.DECLINED | KycStatus.IN_REVIEW,
    sessionId: string,
  ): Promise<void> {
    const copy: Record<typeof status, { title: string; body: string }> = {
      [KycStatus.APPROVED]: {
        title: "You're verified",
        body: 'Your identity is confirmed. Add a payout bank account to start selling.',
      },
      [KycStatus.DECLINED]: {
        title: 'Verification unsuccessful',
        body: "We couldn't verify your identity. Tap to try again with a clear photo of your ID.",
      },
      [KycStatus.IN_REVIEW]: {
        title: 'Verification in review',
        body: 'Your documents are being checked. This is usually done within a day.',
      },
    };
    await this.notify(userId, {
      kind: `KYC_${status}`,
      category: 'ACCOUNT',
      sourceId: sessionId,
      ...copy[status],
      url: PROFILE_URL,
    });
  }

  /**
   * KYC reached a result on CeyPass (kyc.updated). CeyPass gives no session
   * or decision id, so a result is told when it differs from the last KYC
   * notice the member got, keyed on that notice: a repeated event finds it
   * already told, and two at once write one row. A second failure straight
   * after a first (no review between) is not told again.
   */
  async kycChanged(
    userId: string,
    status: KycStatus.APPROVED | KycStatus.DECLINED | KycStatus.IN_REVIEW,
  ): Promise<void> {
    await this.safe('KYC', async () => {
      const last = await this.knex<NotificationRow>('notification')
        .where({ user_id: userId })
        .whereIn('kind', [
          `KYC_${KycStatus.APPROVED}`,
          `KYC_${KycStatus.DECLINED}`,
          `KYC_${KycStatus.IN_REVIEW}`,
        ])
        .orderBy([
          { column: 'created_at', order: 'desc' },
          { column: 'id', order: 'desc' },
        ])
        .first('id', 'kind');
      if (last?.kind === `KYC_${status}`) return;
      await this.kycResult(
        userId,
        status,
        `ceypass:after:${last?.id ?? 'none'}`,
      );
    });
  }

  async bankAccountVerified(account: {
    id: string;
    user_id: string;
    bank_name: string;
    account_number: string;
  }): Promise<void> {
    await this.notify(account.user_id, {
      kind: 'BANK_VERIFIED',
      category: 'ACCOUNT',
      sourceId: account.id,
      title: 'Bank account verified',
      body: `${account.bank_name} ${lastDigits(account.account_number)} is ready for payouts.`,
      url: PROFILE_URL,
    });
  }

  async bankAccountRejected(account: {
    id: string;
    user_id: string;
    bank_name: string;
    account_number: string;
    reviewed_at?: Date | string | null;
  }): Promise<void> {
    // The same account can be resubmitted and rejected again: one notice per review
    const reviewed = account.reviewed_at
      ? new Date(account.reviewed_at).toISOString()
      : new Date().toISOString();
    await this.notify(account.user_id, {
      kind: 'BANK_REJECTED',
      category: 'ACCOUNT',
      sourceId: `${account.id}:${reviewed}`,
      title: 'Bank account not approved',
      body: `${account.bank_name} ${lastDigits(account.account_number)} wasn't approved. Tap to see why and add another account.`,
      url: PROFILE_URL,
    });
  }
}
