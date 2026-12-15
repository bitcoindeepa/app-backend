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
 * Today every member has exactly one wallet, the one the backend always used
 * (their `user.id`), so `botUserOf` gives back the same name as before.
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
