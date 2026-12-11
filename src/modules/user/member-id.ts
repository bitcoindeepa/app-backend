import { createHash } from 'crypto';

/**
 * Who a member is, to us and to the bot.
 *
 * - `user.id` is the member's id here, and it is their **account ID** for
 *   everyone: the UUID the bot and this backend both use for the member's
 *   wallet (bot `docs/dca-backend-integration.md` §1.1). For a Telegram
 *   member it is uuidv5(ACCOUNT_ID_NAMESPACE, telegram id), so both sides
 *   work it out alone. A wallet without Telegram has a random (v4) one; the
 *   bot refuses a version-5 ID for those, so the two never collide.
 * - Members who joined with Telegram before the switch still have their
 *   Telegram ID (decimal) as `user.id` until `bun run rekey:members` moves
 *   them to their account ID (every FK to user.id is ON UPDATE CASCADE). Code
 *   must work with both shapes until then.
 * - `user.telegram_id` is the Telegram ID as its own column (null without
 *   Telegram). It is only a delivery address (DMs, the bot's Telegram
 *   wallet, the Mini App's initData): never a member id. Look Telegram
 *   members up by it (`UserService.findTelegramMember`), never by `user.id`.
 *
 * The bot takes either the Telegram ID or the account ID wherever it names a
 * user, so we send `user.id` as it is.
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

/** A `user.id`: an account ID (or, before the re-key, a Telegram ID) */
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
 * The Telegram ID an old-shape `user.id` is (a Telegram member not re-keyed
 * yet), else null. Not how to find a member's Telegram ID: that is
 * `user.telegram_id` (telegramIdOfMember).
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

/** A random (v4-style) account ID: a wallet without Telegram (an app wallet) */
export const isAppAccountId = (id: string): boolean =>
  isAccountId(id) && id[14] !== '5';

/** A version-5 account ID: worked out from a Telegram ID (a Telegram wallet) */
export const isTelegramAccountId = (id: string): boolean =>
  isAccountId(id) && id[14] === '5';

/** The member columns these helpers read */
export interface MemberIds {
  id: string;
  telegram_id?: string | number | null;
}

/**
 * The member's Telegram ID, or null without Telegram: `user.telegram_id`, or
 * an old-shape `user.id` on a row written before that column existed.
 */
export function telegramIdOfMember(member: MemberIds): string | null {
  if (member.telegram_id !== null && member.telegram_id !== undefined) {
    return String(member.telegram_id);
  }
  return telegramIdOf(member.id);
}

/**
 * The id other systems were given for this member before the re-key, and
 * keep: a Telegram member's Telegram ID (their `user.id` back then), else
 * `user.id` (a member who joined without Telegram keeps it even after adding
 * Telegram). Used where an outside record is keyed by it and must not change
 * (the passkey user handle, CeyPay's externalUserId).
 */
export const stableMemberRef = (member: MemberIds): string =>
  isAppAccountId(member.id)
    ? member.id
    : (telegramIdOfMember(member) ?? member.id);
