import { sameAmount, toApiNumber } from '../../common/money';
import { Injectable, Logger } from '@nestjs/common';
import type { KeyObject } from 'crypto';
import axios, { AxiosResponse, Method } from 'axios';
import { botUserRef, botUserSelector, isMemberId } from '../user/member-id';
import {
  COLLECT_SIGNING_VERSION,
  loadEd25519Key,
  SEND_SIGNING_VERSION,
  sha256hex,
  signBotRequest,
  ANALYTICS_SIGNING_VERSION,
} from './bot-signer';

/**
 * Why a send didn't go through. Settlement uses it to decide what to do next:
 * - LOW_BALANCE: the DCA wallet lacked funds (retried when the bot reports a deposit)
 * - APPROVAL_DELIVERY: above the approval threshold, but the bot couldn't DM
 *   the approval request; nothing was sent (retried, slower)
 * - BUSY: the bot is still processing a send with this memo (retried, slower)
 * - OVER_LIMIT: above the bot's per-transfer max for the wallet (needs a human)
 * - NO_WALLET: the bot doesn't know the recipient's (or our) wallet (needs a human)
 * - REJECTED: any other refusal, nothing was sent
 * - AUTH: signing, timestamp, nonce or IP problem (401/403) - a config issue
 * - UNKNOWN: no answer or a 5xx - it may have gone through; retry with the SAME memo
 */
export type TransferFailure =
  | 'LOW_BALANCE'
  | 'APPROVAL_DELIVERY'
  | 'BUSY'
  | 'OVER_LIMIT'
  | 'NO_WALLET'
  | 'REJECTED'
  | 'AUTH'
  | 'UNKNOWN';

export interface FundTransferRequest {
  amount: number; // satoshis
  to: string; // Telegram user ID
  memo: string; // Transfer memo/description
}

export interface FundTransferResponse {
  success: boolean;
  message?: string;
  transaction_id?: string;
  already_completed?: boolean; // True if transfer was already completed in a previous attempt
  outcome_unknown?: boolean; // True if we got no response (timeout/network) - the transfer may have happened
  failure?: TransferFailure;
  /** 202: above the bot's approval threshold, waiting for a human in Telegram. Poll getSendStatus(). */
  awaiting_approval_id?: string;
  /** On success: the transfer's hash, the same as its row in the user's bot history */
  payment_hash?: string;
}

/** A collect request: we ask a user to pay the DCA wallet (sell flow). */
export type CollectRequestStatus =
  | 'pending'
  | 'approved'
  | 'declined'
  | 'cancelled'
  | 'expired';

export interface CollectRequest {
  id: string;
  status: CollectRequestStatus;
  /** true once the approved payment completed */
  paid: boolean;
  amount: number;
  external_id?: string;
  /** false: the bot couldn't message the user (blocked it); the app can still pay */
  notified?: boolean;
  expires_at?: string;
  /** Set once approved: the user's P2P payment to us */
  transfer?: {
    id: string;
    status: string;
    /** Hash of the invoice the transfer paid: the same as its bot-history row's */
    payment_hash?: string;
    error?: string;
    confirm_by?: string;
  };
}

/**
 * - ok: the bot's answer
 * - unknown: no answer, a 5xx, 429 or 409 in_progress. Safe to ask again:
 *   create is idempotent on external_id, the others don't move anything
 * - refused: a definite 4xx ({code, message} from the bot)
 */
export type CollectResult =
  | { kind: 'ok'; request: CollectRequest }
  | { kind: 'unknown'; message: string }
  | { kind: 'refused'; status: number; code: string; message: string };

/** The member: `telegram_id` for Telegram members, else `account_id` (botUserSelector) */
export type BotUserSelector = { telegram_id: number } | { account_id: string };

export type UserBalanceRequest = BotUserSelector;

export interface UserBalancePot {
  name: string;
  /** sats */
  balance: number;
}

/**
 * The bot's `/api/v1/userbalance` answer. Savings pots aren't separate
 * wallets: their sats stay in the user's wallet and are only earmarked by the
 * bot, so `balance` includes them and can't all be moved.
 */
export interface UserBalanceResponse {
  success: boolean;
  message?: string;
  /** No answer from the bot (timeout, network): not a "no wallet" */
  unreachable?: boolean;
  telegram_id?: number;
  /** The whole wallet in sats, pots included */
  balance?: number;
  balance_lkr?: string;
  /** Spendable sats: `balance` minus pots, never below 0 */
  available_balance?: number;
  available_balance_lkr?: string;
  /** Sats locked in savings pots (withdrawn in the bot before they can move) */
  pot_balance?: number;
  pot_balance_lkr?: string;
  /** Each pot, oldest first */
  pots?: UserBalancePot[];
  first_name?: string;
  last_name?: string;
  username?: string;
  created_at?: string;
}

/**
 * The sats a user can actually move. A bot from before pot balances were
 * returned has no `available_balance`: then the whole `balance` (the old
 * behaviour). Undefined when the answer has no balance at all.
 */
export const spendableSats = (b: UserBalanceResponse): number | undefined => {
  if (typeof b.available_balance === 'number') return b.available_balance;
  return typeof b.balance === 'number' ? b.balance : undefined;
};

/** Sats in savings pots; 0 when the bot didn't say (older bot, or no pots). */
export const potSats = (b: UserBalanceResponse): number =>
  typeof b.pot_balance === 'number' ? b.pot_balance : 0;

export type UserTransactionsRequest = BotUserSelector & {
  limit: number;
  offset: number;
};

export interface BotTransaction {
  id: number;
  time: string;
  direction: 'incoming' | 'outgoing';
  /** 0 for a wallet without Telegram */
  from_id: number;
  to_id: number;
  /** Account IDs (§1.1); "" for transfers from before them, or from older bots */
  from_account?: string;
  to_account?: string;
  from_user?: string;
  to_user?: string;
  type: string;
  amount: number;
  amount_lkr: string;
  memo?: string;
  success: boolean;
}

export interface UserTransactionsResponse {
  success: boolean;
  /** 0 for a wallet without Telegram */
  telegram_id: number;
  account_id?: string;
  count: number;
  limit: number;
  offset: number;
  transactions: BotTransaction[];
  message?: string;
}

/** GET /api/v1/send/status/{id}: an approval-gated send */
export type SendApprovalStatus =
  | 'pending'
  | 'approved'
  | 'executed'
  | 'rejected'
  | 'expired'
  /** Approved, then not paid: no sats moved */
  | 'failed'
  | 'in_flight';

/** The approval ended and nothing was sent */
export const SEND_NOT_SENT: readonly SendApprovalStatus[] = [
  'rejected',
  'expired',
  'failed',
];

export interface SendStatusResponse {
  id?: string;
  status: SendApprovalStatus;
  amount?: number;
  memo?: string;
  /** Once executed: the transfer's hash, the same as its bot-history row */
  payment_hash?: string;
}

// The bot's 400 messages (it has no error codes yet), most specific first.
// Only the "already processing" one quotes our memo, and ours never contain
// these phrases.
const REFUSAL_PATTERNS: [RegExp, TransferFailure][] = [
  [/could not deliver the approval request/i, 'APPROVAL_DELIVERY'],
  [/is already processing/i, 'BUSY'],
  // Only the per-transfer max: other "... cannot exceed" refusals (the memo
  // length, any limit that clears with time) stay REJECTED and are retried
  [/^amount cannot exceed/i, 'OVER_LIMIT'],
  [/not found or has no wallet/i, 'NO_WALLET'],
  [/insufficient|low balance|not enough|balance too low/i, 'LOW_BALANCE'],
];
const APPROVAL_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_HISTORY_PAGE = 250; // the bot's max `limit` for /usertransactions
const MEMO_LOOKUP_PAGES = 4;

@Injectable()
export class BitcoinDeepaService {
  private readonly logger = new Logger(BitcoinDeepaService.name);

  private readonly apiUrl: string;
  private readonly walletId: string;
  private readonly privateKey: KeyObject | null;
  private readonly timeout: number;
  /** An invoice payment can wait up to 60s before /send answers (doc: >= 95s) */
  private readonly sendTimeout: number;
  private readonly sendEndpoint = '/api/v1/send';
  private readonly sendStatusEndpoint = '/api/v1/send/status';
  private readonly collectEndpoint = '/api/v1/collect';
  private readonly balanceEndpoint = '/api/v1/userbalance';
  private readonly userTransactionsEndpoint = '/api/v1/usertransactions';
  private readonly analyticsStatsEndpoint = '/api/v1/analytics/stats';
  /** The bot's analytics key id (`api.analytics.api_keys.<id>`), same key pair */
  private readonly analyticsKeyId: string;

  constructor() {
    this.apiUrl = process.env.BITCOINDEEPA_API_URL || '';
    this.walletId = process.env.BITCOINDEEPA_WALLET_ID || '';
    this.privateKey = loadEd25519Key(
      process.env.BITCOINDEEPA_PRIVATE_KEY_PEM,
      'BITCOINDEEPA_PRIVATE_KEY_PEM',
      this.logger,
    );
    this.timeout = parseInt(process.env.BITCOINDEEPA_TIMEOUT || '10000', 10);
    this.analyticsKeyId =
      process.env.BITCOINDEEPA_ANALYTICS_KEY_ID || 'bitcoindeepa-app';
    this.sendTimeout = parseInt(
      process.env.BITCOINDEEPA_SEND_TIMEOUT || '95000',
      10,
    );
    if (process.env.BITCOINDEEPA_COLLECT_MOCK === 'true') {
      // The mock is gone: a sale only pays out once the bot says it was paid
      this.logger.warn(
        'BITCOINDEEPA_COLLECT_MOCK is set but no longer does anything: sell debits always go to the bot. Remove it.',
      );
    }
  }

  isConfigured(): boolean {
    return !!(this.apiUrl && this.walletId && this.privateKey);
  }

  /**
   * A request to the bot, signed with Ed25519 over
   *   BDB-SEND-ED25519-V1 \n METHOD \n PATH \n QUERY \n TIMESTAMP \n NONCE \n sha256hex(body)
   * The body is serialized once and those exact bytes are hashed and sent.
   * Every call (retries included) gets a fresh timestamp and nonce: the bot
   * rejects a reused nonce.
   *
   * With `collectPayerId` (creating a collect request) the user to charge is
   * named in X-BDB-User and signed, as the line before the body hash:
   *   BDB-COLLECT-ED25519-V1 \n ... \n NONCE \n PAYER TELEGRAM ID \n sha256hex(body)
   */
  private signedRequest<T>(
    method: Extract<Method, 'GET' | 'POST'>,
    pathWithQuery: string,
    body?: object,
    timeoutMs = this.timeout,
    collectPayerId?: string,
  ): Promise<AxiosResponse<T>> {
    if (!this.privateKey) {
      return Promise.reject(new Error('BitcoinDeepa API is not configured'));
    }
    const raw = body ? JSON.stringify(body) : '';
    const signed = signBotRequest({
      version: collectPayerId ? COLLECT_SIGNING_VERSION : SEND_SIGNING_VERSION,
      method,
      pathWithQuery,
      hashedLines: collectPayerId
        ? [collectPayerId, sha256hex(raw)]
        : [sha256hex(raw)],
      key: this.privateKey,
    });

    return axios.request<T>({
      method,
      url: `${this.apiUrl}${pathWithQuery}`,
      data: body ? raw : undefined,
      // Keep axios from re-serializing: the signed bytes must be the sent bytes
      transformRequest: [(data: unknown) => data],
      headers: {
        'Content-Type': 'application/json',
        'X-Wallet-ID': this.walletId,
        ...(collectPayerId ? { 'X-BDB-User': collectPayerId } : {}),
        ...signed,
      },
      timeout: timeoutMs,
    });
  }

  private static errorMessage(error: any, fallback: string): string {
    return String(
      error?.response?.data?.error ||
        error?.response?.data?.message ||
        error?.message ||
        fallback,
    );
  }

  /**
   * What a refused send means. Auth (401/403) is checked first: its message
   * must never be read as a duplicate memo. "Already completed" (the memo is
   * the bot's idempotency key) only counts on a plain rejection (400/409).
   */
  private static classifyRejection(
    httpStatus: number,
    message: string,
  ): FundTransferResponse {
    if (httpStatus === 401 || httpStatus === 403) {
      return { success: false, message, failure: 'AUTH' };
    }
    const lower = String(message).toLowerCase();
    const duplicateMemo =
      (httpStatus === 400 || httpStatus === 409 || httpStatus === 200) &&
      (lower.includes('already completed') || lower.includes('already exists'));
    if (duplicateMemo) {
      return { success: false, message, already_completed: true };
    }
    return {
      success: false,
      message,
      failure:
        REFUSAL_PATTERNS.find(([pattern]) => pattern.test(message))?.[1] ??
        'REJECTED',
    };
  }

  /**
   * Turn a failed send/collect into a result:
   * - no HTTP response (timeout, connection reset) or a 5xx: it may still have
   *   gone through (outcome_unknown). Resending with the SAME memo is safe: a
   *   memo that already completed comes back as "already completed".
   * - otherwise the bot refused it (see classifyRejection)
   */
  private static toFailedTransfer(
    error: unknown,
    message: string,
  ): FundTransferResponse {
    const httpStatus = (error as { response?: { status?: number } })?.response
      ?.status;
    if (httpStatus === undefined || Number(httpStatus) >= 500) {
      return {
        success: false,
        message,
        outcome_unknown: true,
        failure: 'UNKNOWN',
      };
    }
    return BitcoinDeepaService.classifyRejection(Number(httpStatus), message);
  }

  /**
   * Transfer satoshis to user's wallet via BitcoinDeepa API
   */
  async transferFunds(
    amount: number | string, // settlement passes the bigint column's string
    toUserId: string,
    memo: string,
  ): Promise<FundTransferResponse> {
    if (!isMemberId(toUserId)) {
      // `to` also takes usernames and invoices: never send to anything but a
      // member's own wallet (user.id: Telegram ID or account ID)
      return { success: false, message: 'The recipient is not a member ID' };
    }
    const requestBody: FundTransferRequest = {
      // The bot wants a JSON number; whole sats are exact in a double
      amount: toApiNumber(amount),
      to: botUserRef(toUserId),
      memo,
    };

    try {
      const response = await this.signedRequest<
        FundTransferResponse & {
          status?: string;
          payment_hash?: string;
          id?: string;
        }
      >('POST', this.sendEndpoint, requestBody, this.sendTimeout);
      const data = response.data ?? { success: false };

      if (response.status === 202) {
        if (data.status === 'awaiting_approval') {
          const id = BitcoinDeepaService.approvalId(data);
          if (id) {
            this.logger.warn(
              `BitcoinDeepa transfer of ${amount} sats to user ${toUserId} is awaiting approval (bot transaction ${id})`,
            );
            return {
              success: false,
              message: data.message,
              awaiting_approval_id: id,
            };
          }
        }
        // 202 "pending" is an invoice still routing - we never send invoices,
        // so anything else accepted-but-not-done is an unknown outcome
        this.logger.error(
          `BitcoinDeepa transfer of ${amount} sats to user ${toUserId} returned 202 ${data.status ?? ''}: ${data.message ?? ''}`,
        );
        return {
          success: false,
          message:
            data.message ?? `Accepted but not completed (${data.status})`,
          outcome_unknown: true,
          failure: 'UNKNOWN',
        };
      }

      if (!data.success) {
        return BitcoinDeepaService.classifyRejection(
          response.status,
          data.message ?? 'Fund transfer failed',
        );
      }
      this.logger.log(
        `BitcoinDeepa transfer OK: ${amount} sats to user ${toUserId} (status ${response.status})`,
      );
      return data;
    } catch (error: any) {
      const message = BitcoinDeepaService.errorMessage(
        error,
        'Fund transfer failed',
      );
      this.logger.error(
        `BitcoinDeepa transfer failed: ${amount} sats to user ${toUserId}: ${message} (status: ${error.response?.status})`,
      );
      return BitcoinDeepaService.toFailedTransfer(error, message);
    }
  }

  /**
   * The approval id of a 202: a structured field if the bot sends one,
   * otherwise the id after "Transaction ID: " in the message (the documented
   * way). Only the id's own characters, so trailing punctuation isn't taken.
   */
  private static approvalId(data: {
    id?: string;
    transaction_id?: string;
    message?: string;
  }): string | undefined {
    const structured = data.transaction_id ?? data.id;
    if (structured && APPROVAL_ID_PATTERN.test(structured)) return structured;
    return /Transaction ID:\s*([A-Za-z0-9_-]+)/i.exec(data.message ?? '')?.[1];
  }

  /**
   * Status of a send that was held for approval. 'NOT_FOUND' when the bot
   * doesn't know the id (404); null when it can't be read now (network, 5xx).
   */
  async getSendStatus(
    transactionId: string,
  ): Promise<SendStatusResponse | 'NOT_FOUND' | null> {
    try {
      const response = await this.signedRequest<SendStatusResponse>(
        'GET',
        `${this.sendStatusEndpoint}/${encodeURIComponent(transactionId)}`,
      );
      return response.data?.status ? response.data : null;
    } catch (error: any) {
      if (axios.isAxiosError(error) && error.response?.status === 404) {
        return 'NOT_FOUND';
      }
      this.logger.error(
        `BitcoinDeepa send status for ${transactionId} failed: ${BitcoinDeepaService.errorMessage(error, 'Status fetch failed')} (status: ${error.response?.status})`,
      );
      return null;
    }
  }

  /**
   * Whether the user received the settlement transfer for this payment: a
   * successful incoming transfer whose memo ends in `(Ref: <paymentId>)` and
   * whose amount is the payment's sats (checks the latest MEMO_LOOKUP_PAGES
   * pages of their bot history). Matched on the reference, not the whole
   * memo, because the memo format changed between releases and either may
   * have sent it. Null when the history can't be read - the caller must not
   * assume either way.
   */
  async findSettlementTransfer(
    userId: string,
    paymentId: string,
    sats: number | string,
  ): Promise<boolean | null> {
    const ref = `(Ref: ${paymentId})`;
    for (let page = 0; page < MEMO_LOOKUP_PAGES; page++) {
      const history = await this.getUserTransactions(
        userId,
        MAX_HISTORY_PAGE,
        page * MAX_HISTORY_PAGE,
      );
      if (!history.success) return null;
      const found = history.transactions.some(
        (tx) =>
          tx.direction === 'incoming' &&
          tx.success &&
          (tx.memo ?? '').endsWith(ref) &&
          sameAmount(tx.amount, sats, 0),
      );
      if (found) return true;
      if (history.transactions.length < MAX_HISTORY_PAGE) return false;
    }
    return false;
  }

  /**
   * Ask a user to pay the DCA wallet (POST /api/v1/collect). The payer is not
   * in the body: their user.id (Telegram ID, or account ID for members without
   * Telegram) goes in X-BDB-User and the signed text
   * (BDB-COLLECT-ED25519-V1). The bot must have linked them (a login through
   * its /api/v1/init), else 403 payer_not_linked. external_id makes it
   * idempotent: asking again returns the same request (200 instead of 201).
   */
  createCollect(
    payerUserId: string,
    amount: number,
    memo: string,
    externalId: string,
  ): Promise<CollectResult> {
    if (!isMemberId(payerUserId)) {
      // Never sign or send something that isn't a member ID
      return Promise.resolve({
        kind: 'refused',
        status: 400,
        code: 'invalid_payer',
        message: 'The payer is not a member ID',
      });
    }
    return this.collectCall(
      'POST',
      this.collectEndpoint,
      { amount, memo, external_id: externalId },
      botUserRef(payerUserId),
    );
  }

  getCollect(id: string): Promise<CollectResult> {
    return this.collectCall(
      'GET',
      `${this.collectEndpoint}/${encodeURIComponent(id)}`,
    );
  }

  /** Withdraw a pending request. 409 request_closed: it was answered first. */
  cancelCollect(id: string): Promise<CollectResult> {
    return this.collectCall(
      'POST',
      `${this.collectEndpoint}/${encodeURIComponent(id)}/cancel`,
      {},
    );
  }

  private async collectCall(
    method: 'GET' | 'POST',
    path: string,
    body?: object,
    payerRef?: string,
  ): Promise<CollectResult> {
    try {
      const response = await this.signedRequest<CollectRequest>(
        method,
        path,
        body,
        this.timeout,
        payerRef,
      );
      return { kind: 'ok', request: response.data };
    } catch (error: unknown) {
      const response = (
        error as {
          response?: {
            status?: number;
            data?: { code?: unknown; message?: unknown };
          };
        }
      )?.response;
      const status = response?.status;
      const data = response?.data;
      const code = typeof data?.code === 'string' ? data.code : '';
      const message = BitcoinDeepaService.errorMessage(error, 'Collect failed');
      const unknown =
        status === undefined ||
        status >= 500 ||
        status === 429 ||
        (status === 409 && code === 'in_progress');
      this.logger[unknown ? 'warn' : 'error'](
        `BitcoinDeepa ${method} ${path}: ${status ?? 'no answer'} ${code} ${message}`,
      );
      if (unknown) return { kind: 'unknown', message };
      if (status === 401 || (status === 403 && !code)) {
        // Our key, wallet id, clock or IP (a plain-text 403 is the allowlist)
        return { kind: 'refused', status, code: 'auth', message };
      }
      return { kind: 'refused', status, code, message };
    }
  }

  /**
   * How many of the bot's users have a wallet (`users.with_wallet` of GET
   * /api/v1/analytics/stats; `users.total` also counts people who were only
   * tipped and never started the bot). Signed with the same key pair as everything
   * else, under the analytics version line and `X-Key-ID`. The range only
   * shapes the stats' other parts, so ask for today alone. Throws when the
   * bot doesn't answer with a count.
   */
  async getMembersWithWallet(): Promise<number> {
    if (!this.apiUrl || !this.privateKey) {
      throw new Error('BitcoinDeepa API is not configured');
    }
    const today = new Date().toISOString().slice(0, 10);
    const pathWithQuery = `${this.analyticsStatsEndpoint}?start_date=${today}`;
    const signed = signBotRequest({
      version: ANALYTICS_SIGNING_VERSION,
      method: 'GET',
      pathWithQuery,
      hashedLines: [sha256hex('')],
      key: this.privateKey,
    });
    const response = await axios.request<{ users?: { with_wallet?: unknown } }>(
      {
        method: 'GET',
        url: `${this.apiUrl}${pathWithQuery}`,
        headers: { 'X-Key-ID': this.analyticsKeyId, ...signed },
        timeout: this.timeout,
      },
    );
    const count = response.data?.users?.with_wallet;
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
      throw new Error('The bot answered without a user count');
    }
    return count;
  }

  /** `timeoutMs`: a shorter wait where an answer is only nice to have */
  async getUserBalance(
    userId: string,
    timeoutMs?: number,
  ): Promise<UserBalanceResponse> {
    if (!isMemberId(userId)) {
      return { success: false, message: 'Not a member ID' };
    }
    const requestBody: UserBalanceRequest = botUserSelector(userId);
    // No secrets here: the signature, timestamp and nonce are added per call
    this.logger.log(
      `BitcoinDeepa balance request: POST ${this.apiUrl}${this.balanceEndpoint} wallet=${this.walletId} body=${JSON.stringify(requestBody)}`,
    );
    try {
      const response = await this.signedRequest<UserBalanceResponse>(
        'POST',
        this.balanceEndpoint,
        requestBody,
        timeoutMs ?? this.timeout,
      );
      return response.data;
    } catch (error: any) {
      const message = BitcoinDeepaService.errorMessage(
        error,
        'Balance fetch failed',
      );
      this.logger.error(
        `BitcoinDeepa balance fetch failed for user ${userId}: ${message}`,
      );
      return {
        success: false,
        message,
        ...(error?.response ? {} : { unreachable: true }),
      };
    }
  }

  /**
   * Fetch a user's bot transaction (sats send/receive) history via BitcoinDeepa API
   */
  async getUserTransactions(
    userId: string,
    limit = 100,
    offset = 0,
  ): Promise<UserTransactionsResponse> {
    const failed = (message: string): UserTransactionsResponse => ({
      success: false,
      // No answer from the bot: it names no one (nothing reads this field)
      telegram_id: 0,
      count: 0,
      limit,
      offset,
      transactions: [],
      message,
    });
    if (!isMemberId(userId)) return failed('Not a member ID');
    const requestBody: UserTransactionsRequest = {
      ...botUserSelector(userId),
      limit,
      offset,
    };
    try {
      const response = await this.signedRequest<UserTransactionsResponse>(
        'POST',
        this.userTransactionsEndpoint,
        requestBody,
      );
      return response.data;
    } catch (error: any) {
      const message = BitcoinDeepaService.errorMessage(
        error,
        'Fetching transactions failed',
      );
      this.logger.error(
        `BitcoinDeepa transactions fetch failed for user ${userId}: ${message} (status: ${error.response?.status})`,
      );
      return failed(message);
    }
  }
}
