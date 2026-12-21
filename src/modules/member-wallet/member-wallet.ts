import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  accountIdForTelegramId,
  isAppAccountId,
  isTelegramId,
  telegramIdOfMember,
  type MemberIds,
} from '../user/member-id';

/**
 * A member's bot wallets (`member_wallet`, migration 20261216000001).
 *
 * One member (one CeyPass account) can own several wallets: one per Telegram
 * account (kind `telegram`, named by its Telegram ID) and an app wallet (kind
 * `web`, named by its v4 account ID). Money records carry the wallet they pay
 * into or collect from (`wallet_id`); a null `wallet_id` (rows written by an
 * earlier release) means the member's primary wallet.
 *
 * Which wallet a request works with (WalletGuard, on the routes that use
 * one): a Mini App session's is fixed, the Telegram account it was opened
 * from (`user_session.wallet_id`). On the web each browser tab picks its own:
 * the app sends it in the `X-Wallet-Id` header (one of the member's open
 * wallets, else 404 wallet_not_found); without the header it is the member's
 * first open wallet, else none (`wallet_required`). Bot calls name that
 * wallet (`botUserOf`); new plans, buys and sales record it. KYC, bank
 * accounts and limits stay the member's.
 */
export type MemberWalletKind = 'telegram' | 'web';

export interface MemberWallet {
  id: string;
  user_id: string;
  kind: MemberWalletKind;
  telegram_id: string | null;
  app_account_id: string | null;
  label: string | null;
  /**
   * Telegram wallets: whether CeyPass still links this Telegram account to
   * the member (null: never confirmed). `unlinked` gates the Mini App opened
   * from it (telegram-unlink.service.ts)
   */
  ceypass_telegram: 'linked' | 'unlinked' | null;
  created_at: Date;
  closed_at: Date | null;
}

/** The wallet a request works with (RequestWithUser.user.wallet) */
export interface SelectedWallet {
  id: string;
  kind: MemberWalletKind;
  /** For the switcher: "@username" / "Telegram" / "Web wallet" */
  label: string;
  /** How the bot names it (X-BDB-User, balance, history) */
  botUserId: string;
}

/** A wallet as the app sees it (GET /wallets, GET /user/me) */
export interface WalletView {
  id: string;
  kind: MemberWalletKind;
  label: string;
}

export const walletView = (
  wallet: Pick<SelectedWallet, 'id' | 'kind' | 'label'>,
): WalletView => ({ id: wallet.id, kind: wallet.kind, label: wallet.label });

export const WEB_WALLET_LABEL = 'Web wallet';

/** The switcher's name for a wallet */
export function walletLabel(
  wallet: Pick<MemberWallet, 'kind' | 'label'>,
): string {
  if (wallet.kind === 'web') return WEB_WALLET_LABEL;
  return wallet.label || 'Telegram';
}

/** A Telegram wallet's stored label: its @username when it has one */
export const telegramWalletLabel = (
  tgUsername: string | null | undefined,
): string | null => {
  const name = tgUsername?.trim().replace(/^@/, '');
  return name ? `@${name}` : null;
};

/** The header a web tab names its wallet in (WalletGuard) */
export const WALLET_HEADER = 'x-wallet-id';

/** What WalletGuard leaves on the request's user */
export interface WalletOnRequest {
  /**
   * null = none yet (money actions: 409 wallet_required); undefined = an
   * unknown member (the ENABLE_AUTH=false mock user, a legacy JWT for a
   * member we don't have: the caller uses user.id, as before)
   */
  wallet?: SelectedWallet | null;
  /** Set by WalletGuard: a route that reads the wallet without it is a bug */
  walletResolved?: boolean;
}

/**
 * The request's wallet, as WalletGuard resolved it. Throws (500) on a route
 * without WalletGuard, so a forgotten guard can never fall back to the
 * member's primary wallet unnoticed.
 */
export function requestWallet(
  user: WalletOnRequest,
): SelectedWallet | null | undefined {
  if (!user.walletResolved) {
    throw new Error('The wallet was read on a route without WalletGuard');
  }
  return user.wallet;
}

/**
 * The request's wallet for a money action: 409 `wallet_required` when the
 * member has none yet (a web member who hasn't set one up: Link Telegram, or
 * Use a web wallet). Undefined for an unknown member (user.id, as before).
 */
export function requireWallet(
  user: WalletOnRequest,
): SelectedWallet | undefined {
  const wallet = requestWallet(user);
  if (wallet === null) throw walletRequired();
  return wallet;
}

/** How the bot names the request's wallet (`user.id` when unresolved) */
export const requestBotUser = (
  user: WalletOnRequest & { id: string },
): string => requireWallet(user)?.botUserId ?? user.id;

export function walletRequired(): ConflictException {
  return new ConflictException({
    code: 'wallet_required',
    message: 'Set up your wallet first: link Telegram, or use a web wallet.',
  });
}

/** 404: the header names no open wallet of this member's */
export function walletNotFound(): NotFoundException {
  return new NotFoundException({
    code: 'wallet_not_found',
    message: 'No such wallet.',
  });
}

/**
 * 400 web_only: wallets are picked on the web. A Mini App session always
 * works with the Telegram account it was opened from; a header naming
 * another wallet is refused rather than ignored, so the app never shows one
 * wallet while the money moves in another.
 */
export function webOnly(): BadRequestException {
  return new BadRequestException({
    code: 'web_only',
    message: 'Wallets are switched on the web.',
  });
}

/** The wallet columns `botUserOf` reads (also from a join) */
export type WalletRef = Pick<
  MemberWallet,
  'user_id' | 'kind' | 'telegram_id' | 'app_account_id'
>;

/**
 * How the bot names this wallet (`X-BDB-User`, `to`, the collect payer):
 * - an app wallet: its account ID;
 * - a Telegram wallet: the member's `user.id` when it is this Telegram
 *   account's (their account ID, or their Telegram ID before the re-key), so
 *   requests stay exactly as before; else the Telegram account's account ID
 *   (the bot works it out the same way).
 */
export function botUserOf(wallet: WalletRef): string {
  if (wallet.kind === 'web') {
    if (!wallet.app_account_id) throw new Error('Web wallet without an ID');
    return wallet.app_account_id;
  }
  const tg = wallet.telegram_id === null ? null : String(wallet.telegram_id);
  if (!tg || !isTelegramId(tg))
    throw new Error('Telegram wallet without an ID');
  const own = accountIdForTelegramId(tg);
  return wallet.user_id === tg || wallet.user_id === own ? wallet.user_id : own;
}

/**
 * The bot user of a money record: its wallet's, or (no wallet: written by an
 * earlier release) the member's own `user.id`, as before.
 */
export function botUserOfRecord(
  userId: string,
  wallet: Partial<WalletRef> | null | undefined,
): string {
  if (!wallet?.kind) return userId;
  return botUserOf({ ...(wallet as WalletRef), user_id: userId });
}

/**
 * The wallet the backend has always used for this member (named by
 * `user.id`): their app wallet when `user.id` is a v4 account ID (even after
 * they added Telegram: the bot joins that Telegram wallet to it), else their
 * Telegram wallet. Null for a member with neither (shouldn't happen).
 */
export function primaryWalletKey(
  member: MemberIds,
):
  | { kind: 'web'; app_account_id: string }
  | { kind: 'telegram'; telegram_id: string }
  | null {
  if (isAppAccountId(member.id)) {
    return { kind: 'web', app_account_id: member.id };
  }
  const tg = telegramIdOfMember(member);
  return tg ? { kind: 'telegram', telegram_id: tg } : null;
}
