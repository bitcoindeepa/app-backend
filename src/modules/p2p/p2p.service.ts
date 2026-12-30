import {
  accountIdOf,
  isAppAccountId,
  telegramIdOfMember,
} from '../user/member-id';
import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  P2pBotClient,
  P2P_KEY_ENV,
  type P2pBotResponse,
  type P2pCaller,
} from './p2p-bot.client';
import type {
  P2pInitDto,
  P2pInvoiceCreateDto,
  P2pInvoiceDecodeDto,
  P2pInvoicePayDto,
  P2pResolveDto,
  P2pSendDto,
  WalletMoveDto,
} from './dto/p2p.dto';
import type { SelectedWallet } from '../member-wallet/member-wallet';
import { RedisService } from '../redis/redis.service';
import { CacheKeys } from '../redis/utils/cache-keys.util';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import { errorMessage } from '../../common/error-message';
import {
  lkr,
  ROUND_HALF_UP,
  SATOSHIS_PER_BTC,
  toApiNumber,
  toMoney,
} from '../../common/money';
import { BitcoinPriceService } from '../bitcoin-price/bitcoin-price.service';
import { UserService } from '../user/user.service';
import { MemberWalletService } from '../member-wallet/member-wallet.service';
import {
  maskDisplayName,
  normalizeUsername,
  USERNAME_PATTERN,
  USERNAME_RULE,
} from '../user/username';

const P2P_PATH = '/api/v1/p2p';
/** Creates the user's bot wallet; not under /p2p but signed the same way */
const INIT_PATH = '/api/v1/init';
/** Creates a wallet without Telegram, named by its account ID (bot #234) */
const WALLET_PATH = '/api/v1/wallet';

/** What the controller sends back: the bot's status (200/202) and JSON */
export interface P2pResult {
  status: number;
  body: Record<string, unknown>;
}

/** For logs: the bot's error code, or the start of a plain-text answer */
const describeBody = (data: Record<string, unknown>, body: unknown): string =>
  typeof data.code === 'string'
    ? data.code
    : typeof body === 'string'
      ? body.slice(0, 80)
      : '';

/** Reads may be retried freely; a spend with no answer may have gone through */
type P2pPurpose = 'read' | 'spend';

/**
 * Login waits for the bot's /init at most this long: a slow bot mustn't hold
 * up every Mini App launch (login goes on with walletLinked: false).
 */
export const LOGIN_INIT_TIMEOUT_MS = 3_000;

/** A Telegram login credential: only POST /api/v1/init carries one */
export type P2pLoginCredential = Extract<P2pCaller, { value: string }>;

const asObject = (body: unknown): Record<string, unknown> =>
  body && typeof body === 'object' ? (body as Record<string, unknown>) : {};

/**
 * The P2P relay: a user sends sats from their own bot wallet. The Telegram
 * login is checked once, at login (init, which makes the user's bot wallet);
 * after that our session names the user (X-BDB-User, signed V2 with the bot
 * key) and we pass the bot's answer through (its messages are written for
 * users). A user the bot has no wallet for (403 sender_not_found, or
 * login_required from older bots) gets our 403 relogin_required: logging in
 * again makes it (a member without Telegram gets theirs made on the spot). What isn't the user's to
 * fix - our signature, IP allowlist, a bot outage - is mapped:
 * - 401 bad_service_signature / 403 forbidden / plain-text 403 → 502
 *   p2p_unavailable, with an alert (at most hourly): it's our config
 * - no answer or a 5xx on /send → 502 outcome_unknown: it may have gone
 *   through; retrying with the same idempotency_key is safe (the bot returns
 *   the original transfer)
 * - no answer or a 5xx on a read → 503
 */
@Injectable()
export class P2pService {
  private readonly logger = new Logger(P2pService.name);

  constructor(
    private readonly bot: P2pBotClient,
    private readonly redis: RedisService,
    private readonly telegramLogger: TelegramLoggerService,
    private readonly users: UserService,
    private readonly prices: BitcoinPriceService,
    private readonly memberWallets: MemberWalletService,
  ) {}

  /** `botUserId`: the request's wallet as the bot names it (requestBotUser) */
  async me(botUserId: string): Promise<P2pResult> {
    const result = await this.call(
      'GET',
      `${P2P_PATH}/me`,
      user(botUserId),
      'read',
    );
    // The bot answers 0 for a wallet with no Telegram account (a web wallet)
    if (result.body.telegram_id === 0) {
      return { ...result, body: { ...result.body, telegram_id: null } };
    }
    return result;
  }

  /**
   * The login call: forwards the user's fresh Telegram credential (verified
   * by us just before) to the bot's /api/v1/init, which creates their wallet
   * if they never pressed Start (201, created: true; else 200), so X-BDB-User
   * can name them. Called by every login; the credential is not
   * kept. can_message false (new wallets only) means the bot can't message
   * them yet: the app should offer t.me/<bot>?start=...
   */
  async init(
    userId: string,
    credential: P2pLoginCredential,
    dto: P2pInitDto,
  ): Promise<P2pResult> {
    const result = await this.call(
      'POST',
      INIT_PATH,
      credential,
      'read',
      dto.referral_code ? { referral_code: dto.referral_code } : {},
      LOGIN_INIT_TIMEOUT_MS,
    );
    if (result.body.created === true) {
      await this.redis.del(CacheKeys.transaction.dcaSummary(userId));
    }
    return result;
  }

  /**
   * The wallet of a member without Telegram (POST /api/v1/wallet, bot
   * docs §6.1.1): named by their account ID in X-BDB-User, empty body. 201
   * for a new wallet, 200 when it exists, so it is safe on every sign-in.
   * Never for a Telegram member: their wallet comes from /init.
   */
  async createAppWallet(accountId: string): Promise<P2pResult> {
    // Never a Telegram member's (v5) account ID: the bot refuses those here
    if (!isAppAccountId(accountId)) {
      throw new Error('App wallets are named by a random (v4) account ID');
    }
    const result = await this.call(
      'POST',
      WALLET_PATH,
      user(accountId),
      'read',
      {},
      LOGIN_INIT_TIMEOUT_MS,
    );
    if (result.body.created === true) {
      await this.redis.del(CacheKeys.transaction.dcaSummary(accountId));
    }
    return result;
  }

  /**
   * Finds a member by their Bitcoin Deepa @username in our DB (not the bot,
   * and not Telegram usernames). The send then goes to their Telegram ID
   * (`user.telegram_id`). Members without Telegram can't receive yet (the
   * send names the recipient by Telegram ID): 404 for them too. 404
   * recipient_not_found, 400 invalid_username / cannot_send_to_self.
   */
  async resolveRecipient(
    userId: string,
    dto: P2pResolveDto,
  ): Promise<P2pResult> {
    const username = normalizeUsername(dto.to) as string;
    if (!USERNAME_PATTERN.test(username)) {
      throw new HttpException(
        { code: 'invalid_username', message: USERNAME_RULE },
        HttpStatus.BAD_REQUEST,
      );
    }
    const user = await this.users.getUserByUsername(username);
    const telegramId = user ? telegramIdOfMember(user) : null;
    if (!user || !telegramId) {
      throw new HttpException(
        {
          code: 'recipient_not_found',
          message: `No one has @${username} on Bitcoin Deepa`,
        },
        HttpStatus.NOT_FOUND,
      );
    }
    if (user.id === userId) {
      throw new HttpException(
        { code: 'cannot_send_to_self', message: "That's your own username" },
        HttpStatus.BAD_REQUEST,
      );
    }
    return {
      status: HttpStatus.OK,
      body: {
        telegram_id: Number(telegramId),
        account_id: user.account_id ?? accountIdOf(user.id),
        username,
        name: maskDisplayName(
          user.kyc_full_name ||
            [user.first_name, user.last_name].filter(Boolean).join(' '),
        ),
        avatar_seed: user.avatar_seed ?? null,
      },
    };
  }

  /** From the wallet the bot names `botUserId` (the member's, by default) */
  async send(
    userId: string,
    dto: P2pSendDto,
    botUserId = userId,
  ): Promise<P2pResult> {
    const result = await this.call(
      'POST',
      `${P2P_PATH}/send`,
      user(botUserId),
      'spend',
      {
        to_telegram_id: dto.to_telegram_id,
        amount: dto.amount,
        ...(dto.memo ? { memo: dto.memo } : {}),
        idempotency_key: dto.idempotency_key,
      },
    );
    if (result.body.status === 'completed') {
      await this.clearWalletCaches(userId, dto.to_telegram_id);
      await this.redis.del(CacheKeys.transaction.dcaSummary(userId, botUserId));
    }
    return this.withValueAtSend(result);
  }

  /**
   * Between two wallets of the same member (the caller checked both are
   * theirs). An ordinary send for the bot, named by account ID as a web
   * wallet has no Telegram ID: same limits, same idempotency.
   */
  async move(
    userId: string,
    from: SelectedWallet,
    to: SelectedWallet,
    dto: WalletMoveDto,
  ): Promise<P2pResult> {
    const result = await this.call(
      'POST',
      `${P2P_PATH}/send`,
      user(from.botUserId),
      'spend',
      {
        to_account_id: accountIdOf(to.botUserId),
        amount: dto.amount,
        idempotency_key: dto.idempotency_key,
      },
    );
    for (const wallet of [undefined, from.botUserId, to.botUserId]) {
      await this.redis.del(CacheKeys.transaction.dcaSummary(userId, wallet));
    }
    return this.withValueAtSend(result);
  }

  /**
   * What a bolt11 invoice asks for (amount, description, expiry,
   * `over_limit`), for the review screen. Read only: nothing is paid.
   */
  async decodeInvoice(
    botUserId: string,
    dto: P2pInvoiceDecodeDto,
  ): Promise<P2pResult> {
    const result = await this.call(
      'POST',
      `${P2P_PATH}/invoice/decode`,
      user(botUserId),
      'read',
      { invoice: dto.invoice },
    );
    // The bot's amount_lkr is a display string from another price feed
    const body = { ...result.body };
    delete body.amount_lkr;
    return { status: result.status, body };
  }

  /**
   * Pays a bolt11 invoice from the wallet the bot names `botUserId`. The bot
   * waits up to 15 s, then answers 202 in_flight (poll the transfer). It
   * never pays an invoice twice, and the same idempotency key always
   * returns the same transfer.
   */
  async payInvoice(
    userId: string,
    dto: P2pInvoicePayDto,
    botUserId = userId,
  ): Promise<P2pResult> {
    const result = await this.call(
      'POST',
      `${P2P_PATH}/invoice/pay`,
      user(botUserId),
      'spend',
      {
        invoice: dto.invoice,
        ...(dto.memo ? { memo: dto.memo } : {}),
        idempotency_key: dto.idempotency_key,
      },
    );
    if (result.body.status === 'completed') {
      await this.redis.del(CacheKeys.transaction.dcaSummary(userId));
      await this.redis.del(CacheKeys.transaction.dcaSummary(userId, botUserId));
    }
    return this.withValueAtSend(result);
  }

  /**
   * An invoice that pays into the wallet the bot names `botUserId`
   * (receiving: nothing leaves it). When it is paid, lnbits calls the bot's
   * webhook, which counts it once and messages a Telegram member; the app
   * polls receiveStatus.
   */
  async createReceiveInvoice(
    botUserId: string,
    dto: P2pInvoiceCreateDto,
  ): Promise<P2pResult> {
    return this.receiveCall(() =>
      this.call('POST', `${P2P_PATH}/invoice/create`, user(botUserId), 'read', {
        amount: dto.amount,
        ...(dto.memo?.trim() ? { memo: dto.memo.trim() } : {}),
      }),
    );
  }

  /**
   * pending | paid | expired for one of the wallet's own invoices (the bot
   * asks lnbits with that wallet's key; another wallet's is 404). Paid
   * clears the wallet's cached summary so the balance shows it at once.
   */
  async receiveStatus(
    userId: string,
    botUserId: string,
    paymentHash: string,
  ): Promise<P2pResult> {
    const result = await this.receiveCall(() =>
      this.call(
        'GET',
        `${P2P_PATH}/invoice/${encodeURIComponent(paymentHash.toLowerCase())}`,
        user(botUserId),
        'read',
      ),
    );
    if (result.body.status === 'paid') {
      await this.redis.del(CacheKeys.transaction.dcaSummary(userId));
      await this.redis.del(CacheKeys.transaction.dcaSummary(userId, botUserId));
    }
    return result;
  }

  /**
   * A bot from before receiving answers its router's plain-text 404 for
   * these routes (mapped to p2p_error): receiving isn't available yet.
   */
  private async receiveCall(run: () => Promise<P2pResult>): Promise<P2pResult> {
    try {
      return await run();
    } catch (error) {
      if (
        error instanceof HttpException &&
        error.getStatus() === 404 &&
        asObject(error.getResponse()).code === 'p2p_error'
      ) {
        throw new ServiceUnavailableException({
          code: 'receive_unavailable',
          message: 'Receiving with an invoice is not available yet.',
        });
      }
      // The shared outage text talks about sending: same code and status,
      // wording for receiving.
      if (
        error instanceof HttpException &&
        asObject(error.getResponse()).code === 'p2p_unavailable'
      ) {
        throw new HttpException(
          {
            code: 'p2p_unavailable',
            message: 'Receiving is not available right now. Try again later.',
          },
          error.getStatus(),
        );
      }
      throw error;
    }
  }

  /**
   * The user pays a collect request (a sale's debit) from the app, from the
   * wallet it collects from (`botUserId`, the order's). Repeats return the
   * same transfer.
   */
  async approveCollect(
    botUserId: string,
    collectId: string,
  ): Promise<P2pResult> {
    return this.call(
      'POST',
      `${P2P_PATH}/collect/${encodeURIComponent(collectId)}/approve`,
      user(botUserId),
      'spend',
      {},
    );
  }

  async transfer(botUserId: string, id: string): Promise<P2pResult> {
    return this.withValueAtSend(
      await this.call(
        'GET',
        `${P2P_PATH}/transfers/${encodeURIComponent(id)}`,
        user(botUserId),
        'read',
      ),
    );
  }

  /**
   * Adds `value_lkr`: the transfer's sats in LKR at our rate when it was
   * made (exchange_rate_log at its created_at, the price the app quoted),
   * so it doesn't move with today's price. Null when no logged rate is close
   * enough (before the log existed, or the price was down). The bot's own
   * `amount_lkr` is dropped: it's today's price from another feed, as a
   * display string.
   */
  private async withValueAtSend(result: P2pResult): Promise<P2pResult> {
    const body = { ...result.body };
    delete body.amount_lkr;
    const amount = body.amount;
    const createdAt =
      typeof body.created_at === 'string' ? new Date(body.created_at) : null;
    let value: number | null = null;
    if (typeof amount === 'number' && amount > 0 && createdAt) {
      const rate = await this.prices.getLoggedRateAt(createdAt);
      if (rate) {
        // 2-dp LKR, which a double holds exactly (API response)
        value = toApiNumber(
          lkr(
            toMoney(amount).times(toMoney(rate.btcLkr)).div(SATOSHIS_PER_BTC),
            ROUND_HALF_UP,
          ),
        );
      }
    }
    return { status: result.status, body: { ...body, value_lkr: value } };
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    caller: P2pCaller,
    purpose: P2pPurpose,
    body?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<P2pResult> {
    if (!this.bot.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'p2p_unavailable',
        message: 'Sending sats is not available right now.',
      });
    }
    let response: P2pBotResponse;
    try {
      response = await this.bot.request(
        method,
        path,
        caller,
        body,
        ...((timeoutMs === undefined ? [] : [timeoutMs]) as [] | [number]),
      );
    } catch (error) {
      this.logger.error(
        `P2P ${method} ${path}: no answer from the bot (${errorMessage(error)})`,
      );
      throw unreachable(purpose);
    }
    if (
      caller.kind === 'user' &&
      response.status === 403 &&
      asObject(response.body).code === 'sender_not_found'
    ) {
      return this.walletMissing(
        method,
        path,
        caller.userId,
        purpose,
        body,
        timeoutMs,
      );
    }
    return this.mapResponse(method, path, caller, purpose, response);
  }

  /**
   * The bot has no wallet for this member (403 sender_not_found; nothing
   * moved). A web wallet we have a row for (made with POST /wallets/web)
   * is made again on the bot (POST /api/v1/wallet; a repair, never a new
   * wallet: those are only made when the member asks) and the call goes once
   * more (sends carry their idempotency key, collect approvals are
   * idempotent). A Telegram wallet comes from /init, which every Telegram
   * login calls: 403 relogin_required, as for login_required.
   */
  private async walletMissing(
    method: 'GET' | 'POST',
    path: string,
    userId: string,
    purpose: P2pPurpose,
    body?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<P2pResult> {
    if (
      isAppAccountId(userId) &&
      path !== WALLET_PATH &&
      (await this.memberWallets.isWebWallet(userId))
    ) {
      try {
        await this.createAppWallet(userId);
      } catch (error) {
        this.logger.warn(
          `P2P ${method} ${path}: no bot wallet for ${userId}, and creating it failed (${errorMessage(error)})`,
        );
        throw new ServiceUnavailableException({
          code: 'wallet_unavailable',
          message: "Your wallet isn't ready yet. Try again in a minute.",
        });
      }
      this.logger.log(`P2P: created the missing bot wallet of ${userId}`);
      const retried = await this.bot
        .request(
          method,
          path,
          user(userId),
          body,
          ...((timeoutMs === undefined ? [] : [timeoutMs]) as [] | [number]),
        )
        .catch((error: unknown) => {
          this.logger.error(
            `P2P ${method} ${path}: no answer from the bot (${errorMessage(error)})`,
          );
          throw unreachable(purpose);
        });
      if (
        !(
          retried.status === 403 &&
          asObject(retried.body).code === 'sender_not_found'
        )
      ) {
        return this.mapResponse(method, path, user(userId), purpose, retried);
      }
    }
    throw reloginRequired();
  }

  private async mapResponse(
    method: string,
    path: string,
    caller: P2pCaller,
    purpose: P2pPurpose,
    { status, body }: P2pBotResponse,
  ): Promise<P2pResult> {
    const data = asObject(body);
    if (status >= 200 && status < 300) return { status, body: data };

    // Older bots: not linked (never logged in through init). Logging in
    // again links them. 403, not 401: our session is fine, and the app
    // treats a 401 as signed out. Current bots say sender_not_found (call).
    if (status === 403 && data.code === 'login_required') {
      throw reloginRequired();
    }

    const ourConfig =
      (status === 401 && data.code === 'bad_service_signature') ||
      // X-BDB-User missing/bad, or init sent X-BDB-User: our bug, not the user's
      (status === 401 && caller.kind === 'user') ||
      (status === 403 &&
        (data.code === 'forbidden' || typeof body !== 'object'));
    if (ourConfig) {
      await this.alertUnavailable(
        `the bot rejected our P2P call ${method} ${path} (HTTP ${status} ${describeBody(data, body)})`,
      );
      throw new HttpException(
        {
          code: 'p2p_unavailable',
          message: 'Sending sats is not available right now. Try again later.',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
    if (status >= 500) {
      this.logger.error(
        `P2P ${method} ${path}: bot answered HTTP ${status} ${describeBody(data, body)}`,
      );
      // /me's 503 balance_unavailable is the user's to retry: keep its message
      if (purpose === 'read' && data.code && data.message) {
        throw new HttpException(data, HttpStatus.SERVICE_UNAVAILABLE);
      }
      throw unreachable(purpose);
    }
    // init: the bot refused the Telegram credential we just verified (too
    // old for it, or used twice). Logging in again gives a fresh one.
    if (status === 401) {
      throw new HttpException(
        {
          code: 'credential_rejected',
          message:
            typeof data.message === 'string'
              ? data.message
              : 'Log in with Telegram again.',
        },
        HttpStatus.FORBIDDEN,
      );
    }
    // The bot's own 4xx (recipient_not_found, rate_limited, ...)
    throw new HttpException(
      data.code
        ? data
        : { code: 'p2p_error', message: 'Something went wrong. Try again.' },
      status,
    );
  }

  /** Our signature, key or IP allowlist: every P2P call fails until fixed */
  private async alertUnavailable(reason: string): Promise<void> {
    this.logger.error(`P2P unavailable: ${reason}`);
    if (await this.redis.setIfAbsent('dca:alert:p2p-unavailable', 60 * 60)) {
      await this.telegramLogger
        .logAlert(
          'P2P',
          `P2P sends are failing: ${reason}. Check ${P2P_KEY_ENV} (its public key must be the bot's api.p2p.service_public_key), the server clock and the bot's IP allowlist. (Reported at most hourly.)`,
        )
        .catch(() => undefined);
    }
  }

  /** The wallet summary caches the bot balance; both sides just changed */
  private async clearWalletCaches(
    senderId: string,
    recipientId: number,
  ): Promise<void> {
    await this.redis.del(CacheKeys.transaction.dcaSummary(senderId));
    // The cache is keyed by user.id, which isn't the Telegram ID once re-keyed
    const recipient = await this.users
      .findTelegramMember(String(recipientId))
      .catch(() => undefined);
    await this.redis.del(
      CacheKeys.transaction.dcaSummary(recipient?.id ?? String(recipientId)),
    );
  }
}

/** The member logs in again, which makes or links their bot wallet */
function reloginRequired(): HttpException {
  return new HttpException(
    {
      code: 'relogin_required',
      message: 'Please log in again to use your wallet.',
    },
    HttpStatus.FORBIDDEN,
  );
}

function unreachable(purpose: P2pPurpose): HttpException {
  return purpose === 'spend'
    ? new HttpException(
        {
          code: 'outcome_unknown',
          message:
            "We couldn't confirm this payment. Check again: retrying it is safe and won't send twice.",
        },
        HttpStatus.BAD_GATEWAY,
      )
    : new HttpException(
        {
          code: 'p2p_unavailable',
          message: 'Sending sats is not available right now. Try again later.',
        },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
}

const user = (userId: string): P2pCaller => ({ kind: 'user', userId });
