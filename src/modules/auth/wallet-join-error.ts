import { HttpException } from '@nestjs/common';

/**
 * Why the Mini App login couldn't join this member's Telegram wallet to
 * their app wallet (`walletJoinError` in the POST /auth/telegram/miniapp
 * answer), so the app can say how to finish linking. The bot's refusal
 * code, or `unavailable` for no answer, an older bot's 404 or anything
 * else. The app reads exactly these values.
 */
export const WALLET_JOIN_ERRORS = [
  /** 409: savings pot balance or pending items in the Telegram wallet */
  'telegram_wallet_busy',
  /** 403: the bot won't let this Telegram account act (banned, not started) */
  'sender_not_allowed',
  /** 409: this Telegram account's wallet already belongs to another member */
  'telegram_in_use',
  /** 409: this app wallet already has another Telegram account */
  'account_has_telegram',
  /** 404 account_not_found: the bot has no app wallet with this account ID */
  'account_not_found',
  /** 503: the bot's wallet service is down */
  'wallet_unavailable',
  /** No answer, an older bot (plain 404), or an unexpected answer */
  'unavailable',
] as const;

export type WalletJoinError = (typeof WALLET_JOIN_ERRORS)[number];

const BOT_CODES: ReadonlySet<string> = new Set(
  WALLET_JOIN_ERRORS.filter((code) => code !== 'unavailable'),
);

/** The refusal code of a failed POST /api/v1/wallet/telegram */
export function walletJoinErrorOf(error: unknown): WalletJoinError {
  if (!(error instanceof HttpException)) return 'unavailable';
  const body = error.getResponse();
  const code =
    body && typeof body === 'object' && 'code' in body
      ? String((body as { code: unknown }).code)
      : '';
  return BOT_CODES.has(code) ? (code as WalletJoinError) : 'unavailable';
}
