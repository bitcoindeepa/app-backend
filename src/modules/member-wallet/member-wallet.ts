import { ConflictException } from '@nestjs/common';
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
 * Which wallet a request works with is the session's (`user_session.wallet_id`):
 * a Mini App session's is the Telegram account it was opened from (fixed); a
 * web session's is the one chosen in the switcher, else the most recently
 * used Telegram wallet, else the web wallet, else none (`wallet_required`).
 * Bot calls name that wallet (`botUserOf`); new plans, buys and sales record
 * it. KYC, bank accounts and limits stay the member's.
 */
export type MemberWalletKind = 'telegram' | 'web';

export interface MemberWallet {
  id: string;
  user_id: string;
  kind: MemberWalletKind;
  telegram_id: string | null;
  app_account_id: string | null;
  label: string | null;
  created_at: Date;
  closed_at: Date | null;
  last_used_at?: Date | null;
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

/**
 * The request's wallet (`user.wallet`): undefined when not resolved (the
 * ENABLE_AUTH=false mock user, or a legacy JWT for an unknown member: the
 * caller uses `user.id` as before); 409 `wallet_required` when the member
 * has none yet (a web member who hasn't set one up: Link Telegram, or Use a
 * web wallet). Money actions call it before anything else.
 */
export function requireWallet(user: {
  wallet?: SelectedWallet | null;
}): SelectedWallet | undefined {
  if (user.wallet === null) throw walletRequired();
  return user.wallet;
}

/** How the bot names the request's wallet (`user.id` when unresolved) */
export const requestBotUser = (user: {
  id: string;
  wallet?: SelectedWallet | null;
}): string => requireWallet(user)?.botUserId ?? user.id;

export function walletRequired(): ConflictException {
  return new ConflictException({
    code: 'wallet_required',
    message: 'Set up your wallet first: link Telegram, or use a web wallet.',
  });
}

/**
 * 409 wallet_mismatch: a money request named a wallet other than the one
 * this session works with (switched in another tab of the same browser), or
 * named none while the member has several (web). The app reloads its wallet
 * and asks again; nothing was done.
 */
export function walletMismatch(): ConflictException {
  return new ConflictException({
    code: 'wallet_mismatch',
    message:
      'Your wallet changed in another tab. Check which wallet you are using and try again.',
  });
}

/** The wallet a request names (`wallet_id`), as we store ids; null for none */
export const claimedWalletId = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;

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
