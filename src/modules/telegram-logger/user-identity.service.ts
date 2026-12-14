import { Injectable, Logger } from '@nestjs/common';
import { KnexService } from '../knex/knex.service';
import { cleanTgUsername } from '../../common/tg-username';
import { telegramIdOfMember } from '../user/member-id';
import { escapeHtml } from '../../common/escape-html';

/**
 * Who a member is, for ops logs and alerts: the same three facts everywhere
 * (Telegram username, Bitcoin Deepa username, user id).
 */
export interface UserIdentity {
  id: string;
  /**
   * Telegram username. null = Telegram says they have none; undefined = we
   * couldn't find out (not stored yet and the bot couldn't tell us)
   */
  telegram: string | null | undefined;
  /** Bitcoin Deepa @username (claimed in the app); null = not set */
  app: string | null;
  /** Their Telegram ID (`user.telegram_id`), for getChat; null = no Telegram */
  telegramId?: string | null;
}

/** At most this many getChat calls per resolve, so one big list can't stall a log */
const MAX_LOOKUPS_PER_RESOLVE = 10;
const LOOKUP_TIMEOUT_MS = 3_000;
/** Telegram said "no username": ask again after this long */
const NO_USERNAME_TTL_MS = 6 * 60 * 60_000;
/** getChat failed (bot never met them, network): ask again after this long */
const LOOKUP_FAILED_TTL_MS = 60 * 60_000;
const MAX_REMEMBERED = 10_000;

/**
 * The member's searchable ops-log tag. Telegram hashtags end at "-", so a
 * UUID's hyphens are dropped (`#UID3f2a…`); a numeric id stays as it is.
 */
export const uidTag = (id: string): string => `#UID${id.replace(/-/g, '')}`;

const telegramText = (identity: UserIdentity): string =>
  identity.telegram ?? (identity.telegram === null ? 'no username' : 'unknown');

/**
 * Routine logs (HTML): three lines. Never an "@", so nobody is mentioned or
 * notified (an app username can even be someone else's Telegram name). The
 * Telegram username links to the profile (t.me is a link, not a mention).
 */
export function userBlockHtml(identity: UserIdentity): string {
  const tg = identity.telegram
    ? `<a href="https://t.me/${encodeURIComponent(identity.telegram)}">${escapeHtml(identity.telegram)}</a>`
    : telegramText(identity);
  const app = identity.app
    ? `<code>${escapeHtml(identity.app)}</code>`
    : 'not set';
  return `Telegram: ${tg}\nApp user: ${app}\nUser ID: <b>${escapeHtml(uidTag(identity.id))}</b>`;
}

/** Alert fields and table cells (plain text): the same facts on one line */
export function userLabel(identity: UserIdentity): string {
  return `Telegram: ${telegramText(identity)} · App user: ${identity.app ?? 'not set'} · ${uidTag(identity.id)}`;
}

/** No user id at all (an orphan payment): still the same shape */
export const UNKNOWN_USER: UserIdentity = {
  id: '?',
  telegram: undefined,
  app: null,
};

/**
 * Looks members up for logs. `user.tg_username` is only written at a
 * Telegram login, so members who haven't logged in with Telegram since the
 * column was added (long-lived web sessions, passkey sign-ins) have none
 * stored. For those the bot is asked (getChat works for anyone who has
 * opened the bot or the Mini App) and the answer is stored. Never throws.
 */
@Injectable()
export class UserIdentityService {
  private readonly logger = new Logger(UserIdentityService.name);
  private readonly botToken = process.env.TELEGRAM_BOT_TOKEN;
  /** id → until when not to ask Telegram again, and what it last said */
  private readonly remembered = new Map<
    string,
    { until: number; telegram: null | undefined }
  >();

  constructor(private readonly knexService: KnexService) {}

  /** `askTelegram: false`: only what our DB has (no getChat, nothing stored) */
  async resolve(
    ids: ReadonlyArray<string | null | undefined>,
    { askTelegram = true }: { askTelegram?: boolean } = {},
  ): Promise<Map<string, UserIdentity>> {
    const wanted = [
      ...new Set(ids.filter((id): id is string => !!id && id !== '?')),
    ];
    const result = new Map<string, UserIdentity>(
      wanted.map((id) => [id, { id, telegram: undefined, app: null }]),
    );
    if (wanted.length === 0) return result;

    try {
      const rows = await this.knexService
        .knex('user')
        .whereIn('id', wanted)
        .select<
          {
            id: string;
            username: string | null;
            tg_username: string | null;
            telegram_id: string | null;
          }[]
        >('id', 'username', 'tg_username', 'telegram_id');
      for (const row of rows) {
        result.set(String(row.id), {
          id: String(row.id),
          telegram: row.tg_username ?? undefined,
          app: row.username ?? null,
          telegramId: telegramIdOfMember(row),
        });
      }
    } catch (error) {
      this.logger.warn(
        `User lookup for logs failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!askTelegram) return result;
    const missing = [...result.values()].filter(
      (u) => u.telegram === undefined,
    );
    const now = Date.now();
    const toAsk: UserIdentity[] = [];
    for (const identity of missing) {
      const known = this.remembered.get(identity.id);
      if (known && known.until > now) identity.telegram = known.telegram;
      else if (toAsk.length < MAX_LOOKUPS_PER_RESOLVE) toAsk.push(identity);
    }
    await Promise.all(toAsk.map((identity) => this.askTelegram(identity)));
    return result;
  }

  /**
   * Where to DM the member: their Telegram ID, or null without Telegram (or
   * unknown). Read from `user.telegram_id`, never from `user.id`.
   */
  async telegramChatId(userId: string): Promise<string | null> {
    const row = await this.knexService
      .knex('user')
      .where('id', userId)
      .first<
        { id: string; telegram_id: string | null } | undefined
      >('id', 'telegram_id');
    return row ? telegramIdOfMember(row) : null;
  }

  async resolveOne(id: string | null | undefined): Promise<UserIdentity> {
    if (!id) return UNKNOWN_USER;
    return (await this.resolve([id])).get(id) ?? UNKNOWN_USER;
  }

  /** Bot API getChat for the member; stores the username when there is one */
  private async askTelegram(identity: UserIdentity): Promise<void> {
    if (!this.botToken) return;
    // A member without Telegram has nothing to ask. Not in our DB: an
    // old-shape id is the Telegram ID
    const chatId =
      identity.telegramId === undefined
        ? telegramIdOfMember({ id: identity.id })
        : identity.telegramId;
    if (!chatId) {
      identity.telegram = null;
      return;
    }
    let telegram: string | null | undefined;
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${this.botToken}/getChat`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId }),
          signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        },
      );
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        result?: { type?: string; username?: string };
      };
      // Only a private chat is the member; anything else, don't trust it
      if (response.ok && data.ok && data.result?.type === 'private') {
        telegram = cleanTgUsername(data.result.username);
      }
    } catch {
      telegram = undefined;
    }

    identity.telegram = telegram;
    if (telegram) {
      this.remembered.delete(identity.id);
      // Only fills a gap: a later Telegram login stays the source of truth
      await this.knexService
        .knex('user')
        .where('id', identity.id)
        .whereNull('tg_username')
        .update({ tg_username: telegram })
        .catch((error: unknown) =>
          this.logger.warn(
            `Storing Telegram username for ${identity.id} failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      return;
    }
    if (this.remembered.size >= MAX_REMEMBERED) this.remembered.clear();
    const none = telegram === null;
    this.remembered.set(identity.id, {
      telegram: none ? null : undefined,
      until: Date.now() + (none ? NO_USERNAME_TTL_MS : LOOKUP_FAILED_TTL_MS),
    });
  }
}
