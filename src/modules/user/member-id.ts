import { createHash } from 'crypto';

/**
 * Who a member is, to us and to the bot.
 *
 * - `user.id` is the member's id here. For everyone who signed in with
 *   Telegram it is their Telegram ID in decimal, and it never changes. A
 *   member who joins without Telegram (Sign in with CeyPass) gets their
 *   account ID as `user.id` instead.
 * - The **account ID** is the UUID the bot and this backend both use for the
 *   member's wallet (bot `docs/dca-backend-integration.md` §1.1). For a
 *   Telegram member it is uuidv5(ACCOUNT_ID_NAMESPACE, telegram id), so both
 *   sides work it out alone. A wallet without Telegram has a random (v4) one;
 *   the bot refuses a version-5 ID for those, so the two never collide.
 * - `user.telegram_id` is the Telegram ID as its own column (null without
 *   Telegram). Telegram DMs need it.
 *
 * The bot takes either the Telegram ID or the account ID wherever it names a
 * user. We send `user.id` as it is: the Telegram ID for Telegram members (so a
 * bot from before account IDs keeps working), the account ID for the rest.
 */
export const ACCOUNT_ID_NAMESPACE = '484eb627-3584-4d97-af4a-5f90609c1f57';

/** At most 16 digits: Telegram IDs fit in 52 bits, below 2^53 (checked too) */
const TELEGRAM_ID = /^[1-9][0-9]{0,15}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A Telegram user ID in decimal (no sign, no leading zero) */
export const isTelegramId = (id: string): boolean =>
  TELEGRAM_ID.test(id) && Number.isSafeInteger(Number(id));

/** An account ID as the bot writes it: a lower-case UUID */
export const isAccountId = (id: string): boolean => UUID.test(id);

/** A `user.id`: a Telegram ID, or an account ID for members without Telegram */
export const isMemberId = (id: string): boolean =>
  isTelegramId(id) || isAccountId(id);

/** RFC 9562 version-5 UUID (SHA-1) of `name` in `namespace` */
export function uuidV5(namespace: string, name: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  if (ns.length !== 16) throw new Error('Invalid UUID namespace');
  const hash = createHash('sha1')
    .update(ns)
    .update(Buffer.from(name, 'utf8'))
    .digest();
  const b = hash.subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50; // version 5
  b[8] = (b[8] & 0x3f) | 0x80; // RFC variant
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The account ID of a Telegram member (the same one the bot computes) */
export function accountIdForTelegramId(telegramId: string): string {
  if (!isTelegramId(telegramId)) {
    throw new Error('Not a Telegram ID');
  }
  return uuidV5(ACCOUNT_ID_NAMESPACE, telegramId);
}

/**
 * The member's Telegram ID from their `user.id`, or null when they joined
 * without Telegram (their id is then their account ID).
 */
export const telegramIdOf = (userId: string): string | null =>
  isTelegramId(userId) ? userId : null;

/**
 * The member's account ID from their `user.id`. Rows written by a release
 * from before `user.account_id` have none stored; this gives the same value.
 */
export function accountIdOf(userId: string): string {
  if (isTelegramId(userId)) return accountIdForTelegramId(userId);
  if (isAccountId(userId)) return userId;
  throw new Error('Not a member ID');
}

/**
 * How the bot names this member (`X-BDB-User`, `to`, the collect payer, the
 * balance and history calls): `user.id` unchanged, once checked. Throws for
 * anything else, so a bad value never reaches a signed request.
 */
export function botUserRef(userId: string): string {
  if (isMemberId(userId)) return userId;
  throw new Error('Not a member ID');
}

/**
 * The member in the bot's JSON bodies (`/userbalance`, `/usertransactions`):
 * `telegram_id` for Telegram members (every bot release knows it), else
 * `account_id`.
 */
export function botUserSelector(
  userId: string,
): { telegram_id: number } | { account_id: string } {
  const ref = botUserRef(userId);
  // Telegram IDs are below 2^53 (Telegram says at most 52 bits), so a JS
  // number holds them exactly, as the bot's JSON expects.
  return isTelegramId(ref) ? { telegram_id: Number(ref) } : { account_id: ref };
}
