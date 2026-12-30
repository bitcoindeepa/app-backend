import { toApiNumber, toApiNumberOrNull, toMoney } from '../../common/money';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import { UserService } from '../user/user.service';
import { MemberWalletService } from '../member-wallet/member-wallet.service';
import { MemberContactService } from '../ceypass/member-contact.service';
import { PayHereService } from '../payhere/payhere.service';
import { BitcoinPriceService } from '../bitcoin-price/bitcoin-price.service';
import type { Status } from '../transaction/transaction.service';
import { RedisService } from '../redis/redis.service';
import { CacheKeys } from '../redis/utils/cache-keys.util';
import {
  unpaidBuyOrderView,
  type BuyOrderView,
  type PendingBuyOrderRow,
} from './buy-order-view';
import { computeBuyFees } from '../../common/buy-fees';
import {
  buyLimits,
  paidOneTimeLkr,
  reservedOneTimeLkr,
} from '../../common/buy-limits';

const CURRENCY = 'LKR';

export type { BuyOrderStatus, BuyOrderView } from './buy-order-view';

@Injectable()
export class BuyService {
  private readonly logger = new Logger(BuyService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly userService: UserService,
    private readonly memberContact: MemberContactService,
    private readonly payHereService: PayHereService,
    private readonly bitcoinPriceService: BitcoinPriceService,
    private readonly redisService: RedisService,
    private readonly memberWallets: MemberWalletService,
  ) {}

  private get knex(): Knex {
    return this.knexService.knex;
  }

  /** Live BTC/LKR, fees and limits for the buy screen. An estimate only. */
  async getPrice(): Promise<{
    btcLkrPrice: number;
    paymentProcessorFeeBasisPoints: number;
    bitcoindeepaFeeBasisPoints: number;
    minLkr: number;
    maxLkr: number;
    dailyMaxLkr: number;
  }> {
    const rate = await this.bitcoinPriceService.getBtcLkrRate();
    if (!rate) {
      throw new ServiceUnavailableException(
        'Bitcoin price is unavailable right now, please try again shortly',
      );
    }
    // Fees don't depend on the amount; computed on 0 just to read the bps
    const fees = computeBuyFees(0);
    return {
      btcLkrPrice: rate.btcLkr,
      paymentProcessorFeeBasisPoints: fees.paymentProcessorFeeBps,
      bitcoindeepaFeeBasisPoints: fees.bitcoindeepaFeeBps,
      minLkr: buyLimits.minLkr(),
      maxLkr: buyLimits.maxLkr(),
      dailyMaxLkr: buyLimits.dailyMaxLkr(),
    };
  }

  /**
   * Store a ONE_TIME buy_order and return its PayHere checkout link.
   * The webhook only accepts a one-off payment for an order stored here, for
   * exactly this amount.
   */
  async createPayHereLink(
    userId: string,
    amountLkr: number,
    /** The wallet it pays into (the request's; undefined: the primary) */
    walletId?: string,
  ): Promise<{ link: string; order_id: string }> {
    this.payHereService.checkoutUrls(); // 503 before storing an order nobody can pay
    const min = buyLimits.minLkr();
    const max = buyLimits.maxLkr();
    if (amountLkr < min || amountLkr > max) {
      throw new BadRequestException(
        `Amount must be between ${min.toLocaleString('en-US')} and ${max.toLocaleString('en-US')} LKR`,
      );
    }

    const user = await this.userService.getUserOrThrow(userId);
    // 409 checkout_details_required: the app asks for them and tries again
    const contact = await this.memberContact.forCheckout(user);

    const orderId = randomUUID();
    await this.knex.transaction(async (trx) => {
      // Two checkouts at the same moment are limit-checked one after the
      // other (each sees the other's reservation)
      const member = await trx('user')
        .where('id', userId)
        .forNoKeyUpdate()
        .first<{ retired_at: Date | null } | undefined>('retired_at');
      // Joined into another member a moment ago: signed out, sign in again
      if (member?.retired_at) throw new UnauthorizedException();
      await this.assertLinkRate(trx, userId);
      await this.assertWithinDailyLimit(trx, userId, amountLkr);
      await trx('buy_order').insert({
        order_id: orderId,
        user_id: userId,
        wallet_id:
          walletId ??
          (await this.memberWallets.primaryWalletIdFor(userId, trx)),
        package_id: null,
        kind: 'ONE_TIME',
        amount: amountLkr,
        currency: CURRENCY,
        expires_at: trx.raw(`now() + make_interval(mins => ?)`, [
          buyLimits.orderTtlMinutes(),
        ]),
      });
    });
    // History lists unpaid checkouts (include_pending): show this one now
    await this.redisService.delByPattern(
      CacheKeys.patterns.userTransactionLists(userId),
    );

    const link = this.payHereService.getLink({
      user_id: userId,
      order_id: orderId,
      amount: String(amountLkr),
      currency: CURRENCY,
      first_name: contact.first_name,
      last_name: contact.last_name,
      email: contact.email,
      phone: contact.phone,
      address: contact.address,
      city: contact.city,
      country: contact.country,
      items: 'Sats Purchase',
      type: 'checkout',
      // The app's success/cancel pages show this order's progress
      return_query: { buy_order: orderId },
    });
    this.logger.log(
      `One-time buy link generated for user ${userId}: ${amountLkr} ${CURRENCY}, order ${orderId}`,
    );
    return { link, order_id: orderId };
  }

  /**
   * At most BUY_LINKS_PER_HOUR checkouts per user per hour. Counted from
   * buy_order (every link stores one), so it holds across instances.
   */
  private async assertLinkRate(
    db: Knex.Transaction,
    userId: string,
  ): Promise<void> {
    const row = await db('buy_order')
      .where('user_id', userId)
      .where('kind', 'ONE_TIME')
      .where('created_at', '>', db.raw("now() - interval '1 hour'"))
      .count<{ count: string }[]>('* as count')
      .first();
    if (Number(row?.count ?? 0) >= buyLimits.linksPerHour()) {
      throw new HttpException(
        'Too many checkouts started. Please try again in a while.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Refuse a checkout that would take the member past the rolling 24h limit:
   * payments already made plus checkouts that can still be paid (reserved
   * until they expire). The webhook checks again when a payment arrives.
   */
  private async assertWithinDailyLimit(
    db: Knex.Transaction,
    userId: string,
    amountLkr: number,
  ): Promise<void> {
    const used = (await paidOneTimeLkr(db, userId)).plus(
      await reservedOneTimeLkr(db, userId),
    );
    const max = buyLimits.dailyMaxLkr();
    if (used.plus(amountLkr).gt(max)) {
      const remaining = toMoney(max).minus(used);
      const left = remaining.lt(0) ? 0 : toApiNumber(remaining);
      throw new BadRequestException(
        left > 0
          ? `You can buy up to ${left.toLocaleString('en-US')} LKR more today (unfinished checkouts count until they expire)`
          : `You've reached today's limit of ${max.toLocaleString('en-US')} LKR (unfinished checkouts count until they expire)`,
      );
    }
  }

  /** A one-time order of this user, with its payment's progress. */
  async getOrder(userId: string, orderId: string): Promise<BuyOrderView> {
    const order = await this.knex<
      PendingBuyOrderRow & { user_id: string; kind: string }
    >('buy_order')
      .select('order_id', 'amount', 'currency', 'created_at', 'expires_at')
      .where({ order_id: orderId, user_id: userId, kind: 'ONE_TIME' })
      .first();
    if (!order) throw new NotFoundException('Order not found');

    // Normally one payment; if the order was paid twice, show the latest
    const tx = await this.knex<{
      payhere_pay_id: string;
      status: Status;
      satoshis_purchased: string | null;
      settled: boolean;
      hold_reason: string | null;
      refunded_at: Date | null;
      created_at: Date;
    }>('transaction')
      .select(
        'payhere_pay_id',
        'status',
        'satoshis_purchased',
        'settled',
        'hold_reason',
        'refunded_at',
      )
      .where('payhere_order_id', orderId)
      .orderBy('created_at', 'desc')
      .first();

    if (!tx) return unpaidBuyOrderView(order);
    return {
      ...unpaidBuyOrderView(order),
      status: tx.status,
      payhere_pay_id: tx.payhere_pay_id,
      satoshis: toApiNumberOrNull(tx.satoshis_purchased),
      settled: tx.settled,
      // The reason is for the team, not the member
      held: !!tx.hold_reason && !tx.settled && !tx.refunded_at,
      refunded: !!tx.refunded_at,
    };
  }
}
