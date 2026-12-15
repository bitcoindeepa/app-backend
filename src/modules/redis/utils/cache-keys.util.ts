/**
 * Utility class for generating consistent cache keys
 */
export class CacheKeys {
  private static readonly PREFIX = 'dca';

  // Package-related cache keys
  static packages = {
    all: (): string => `${CacheKeys.PREFIX}:packages:all`,
    byId: (id: string): string => `${CacheKeys.PREFIX}:packages:id:${id}`,
  };

  // A member's wallets
  static wallet = {
    /** The Telegram accounts their CeyPass shares that could be added (TelegramOffersService) */
    telegramOffers: (userId: string): string =>
      `${CacheKeys.PREFIX}:wallet:telegram-offers:user:${userId}`,
    /** A Mini App launch asked CeyPass about this Telegram account lately (TelegramUnlinkService) */
    telegramChecked: (telegramId: string): string =>
      `${CacheKeys.PREFIX}:wallet:ceypass-telegram-checked:${telegramId}`,
    /** This Mini App session is connecting CeyPass again: its launch's initData (TelegramUnlinkService) */
    reconnectInitData: (sessionId: string): string =>
      `${CacheKeys.PREFIX}:wallet:ceypass-reconnect:session:${sessionId}`,
  };

  // User-related cache keys
  static user = {
    subscription: (userId: string): string =>
      `${CacheKeys.PREFIX}:subscription:user:${userId}`,
  };

  // Transaction-related cache keys
  static transaction = {
    // /transaction/list. `history` (was `transactions`) since pages hold
    // BUY and SELL items: a new build never serves a page cached in the
    // old shape, and an old build never serves one in the new shape.
    // `pending`: with the member's unpaid checkouts (`include_pending`).
    // `wallet`: one wallet's history (member_wallet.id); cleared with the
    // member's (userTransactionLists)
    list: (
      userId: string,
      page: number,
      limit: number,
      includePending = false,
      walletId?: string,
    ): string =>
      `${CacheKeys.PREFIX}:history:user:${userId}:page:${page}:limit:${limit}${includePending ? ':pending' : ''}${walletId ? `:wallet:${walletId}` : ''}`,
    /** Per member, and per wallet once a request picks one (latestWallets) */
    latest: (userId: string, walletId?: string): string =>
      `${CacheKeys.PREFIX}:transaction:latest:user:${userId}${walletId ? `:wallet:${walletId}` : ''}`,
    latestWallets: (userId: string): string =>
      `${CacheKeys.PREFIX}:transaction:latest:user:${userId}:wallet:*`,
    /**
     * Per member, and per wallet (as the bot names it) once a request picks
     * one: clearing the member's key clears theirs too (dcaSummaryWallets)
     */
    dcaSummary: (userId: string, botUserId?: string): string =>
      `${CacheKeys.PREFIX}:dca:summary:user:${userId}${botUserId ? `:wallet:${botUserId}` : ''}`,
    dcaSummaryWallets: (userId: string): string =>
      `${CacheKeys.PREFIX}:dca:summary:user:${userId}:wallet:*`,
  };

  // Bitcoin price cache keys
  static bitcoin = {
    ceylonCashBtcUsd: (): string => `${CacheKeys.PREFIX}:btc:usd:ceyloncash`,
    ceypayUsdtLkr: (): string => `${CacheKeys.PREFIX}:btc:usdt-lkr:ceypay`,
    cmc24hChange: (): string => `${CacheKeys.PREFIX}:btc:change-24h:cmc`,
    // Not under btc:* - clearing the price cache must not release the claim
    rateLogClaim: (): string => `${CacheKeys.PREFIX}:rate-log:claim`,
  };

  // Sell flow cache keys
  static sell = {
    banks: (): string => `${CacheKeys.PREFIX}:sell:banks`,
    // An order read asks the bot about its collect request at most this often
    collectSync: (orderId: string): string =>
      `${CacheKeys.PREFIX}:sell:collect-sync:${orderId}`,
    // "Collect is failing because of our setup" alert, at most hourly
    collectUnavailableAlert: (): string =>
      `${CacheKeys.PREFIX}:alert:sell-collect-unavailable`,
  };

  // PayHere webhook: per-order counters (not under btc:* or history:*, so
  // clearing a cache never resets them)
  static payhere = {
    // PayHere API lookups the webhook made for an order this hour
    lookups: (orderId: string): string =>
      `${CacheKeys.PREFIX}:payhere:lookups:${orderId}`,
    // Refused/throttled notifications for an order this hour (alert throttle)
    refusedAlerts: (orderId: string): string =>
      `${CacheKeys.PREFIX}:payhere:refused:${orderId}`,
  };

  // P2P relay
  static p2p = {
    webIdToken: (userId: string): string =>
      `${CacheKeys.PREFIX}:p2p:id-token:${userId}`,
  };

  // Pattern generators for bulk operations
  static patterns = {
    userTransactionLists: (userId: string): string =>
      `${CacheKeys.PREFIX}:history:user:${userId}:*`,
    allBitcoinPrices: (): string => `${CacheKeys.PREFIX}:btc:*`,
  };
}
