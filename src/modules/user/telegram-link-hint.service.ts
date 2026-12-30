import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { RedisService } from '../redis/redis.service';
import { CeyPassApiService } from '../ceypass/ceypass-api.service';
import { UserService, type User } from './user.service';
import { telegramIdOfMember } from './member-id';
import { errorMessage } from '../../common/error-message';
import { liveCeyPassLink } from '../ceypass/ceypass-state';

/** The Mini App start param of a launch from the web "Link your Telegram wallet" step */
export const WEB_LINK_PREFIX = 'wl_';
const TICKET_TTL_SECONDS = 30 * 60;
const HINT_TTL_SECONDS = 24 * 60 * 60;

/** What the web step learned from that launch (GET /user/me `telegram_link`) */
export interface TelegramLinkHint {
  /** The Telegram account's member is linked to another CeyPass account */
  status: 'other_ceypass';
  /** That account's email, masked (r•••@gmail.com); null if CeyPass can't say */
  email_hint: string | null;
}

interface StoredHint {
  status: 'other_ceypass';
  /** The Telegram account's member (its CeyPass link is read live) */
  memberId: string;
}

const ticketKey = (ticket: string) =>
  `dca:tg-link-ticket:${createHash('sha256').update(ticket).digest('hex')}`;
const hintKey = (memberId: string) => `dca:tg-link-hint:${memberId}`;

/** r•••@gmail.com: first character, then the domain */
export function maskEmail(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at < 1 || at === email.length - 1) return null;
  return `${email[0]}•••${email.slice(at)}`;
}

/**
 * The web "Link your Telegram wallet" step opens the Mini App. Usually the
 * launch joins the two (CeyPass knows the Telegram account as this web
 * member's). But when that Telegram account's member is already linked to a
 * *different* CeyPass account, the launch signs in as them and the web
 * member never hears why the step doesn't tick: they signed in on the web
 * with the wrong CeyPass account.
 *
 * So the step opens the Mini App with a one-time ticket (start param
 * `wl_<ticket>`, inside Telegram's signed initData) naming the web member.
 * If the launch ends on another member linked to another CeyPass account,
 * the web member gets a hint for 24 h: which account (masked email, read
 * live from CeyPass, never stored). Only that web member sees it, and only
 * after opening the Mini App from that Telegram account with their ticket.
 */
@Injectable()
export class TelegramLinkHintService {
  private readonly logger = new Logger(TelegramLinkHintService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly ceypass: CeyPassApiService,
    private readonly userService: UserService,
  ) {}

  isEnabled(): boolean {
    return this.redis.isEnabled();
  }

  /** A one-time start param for this web member's step (null: nothing to link) */
  async startParamFor(member: User): Promise<string | null> {
    if (telegramIdOfMember(member)) return null;
    const ticket = randomBytes(18).toString('base64url');
    await this.redis.set(
      ticketKey(ticket),
      { memberId: member.id },
      { ttl: TICKET_TTL_SECONDS },
    );
    return `${WEB_LINK_PREFIX}${ticket}`;
  }

  /**
   * After a Mini App login that came from a web step (`startParam` from the
   * verified initData): the ticket is used up; the web member gets a hint
   * when the login ended on another member linked to another CeyPass
   * account. Never throws.
   */
  async afterMiniAppLogin(
    startParam: string | undefined,
    loggedInAs: string,
  ): Promise<void> {
    if (!startParam?.startsWith(WEB_LINK_PREFIX)) return;
    try {
      const ticket = startParam.slice(WEB_LINK_PREFIX.length);
      const pending = await this.redis.take<{ memberId: string }>(
        ticketKey(ticket),
      );
      if (!pending) return;
      const webId = pending.memberId;
      if (webId === loggedInAs) {
        // Joined: the step ticks, nothing to say
        await this.redis.del(hintKey(webId));
        return;
      }
      const [web, other] = await Promise.all([
        this.userService.getUserById(webId),
        this.userService.getUserById(loggedInAs),
      ]);
      if (!web || !other || telegramIdOfMember(web)) return;
      // A Telegram member without a live CeyPass link (none, or a dead one
      // they must connect again): the usual connect/switchover decides;
      // nothing about another account to tell
      const otherLink = liveCeyPassLink(other);
      if (!otherLink) return;
      if (otherLink === web.ceypass_link_id) return;
      const hint: StoredHint = { status: 'other_ceypass', memberId: other.id };
      await this.redis.set(hintKey(webId), hint, { ttl: HINT_TTL_SECONDS });
      this.logger.log(
        `Web member ${webId} opened the Mini App as ${other.id}, linked to another CeyPass account`,
      );
    } catch (error) {
      this.logger.warn(`Telegram link hint not saved: ${errorMessage(error)}`);
    }
  }

  /** The hint for this web member, if any (never throws) */
  async hintFor(member: User): Promise<TelegramLinkHint | null> {
    if (telegramIdOfMember(member)) return null;
    const stored = await this.redis.get<StoredHint>(hintKey(member.id));
    if (stored?.status !== 'other_ceypass') return null;
    const other = await this.userService
      .getUserById(stored.memberId)
      .catch(() => null);
    // Unlinked, its link dead, or gone since: the hint no longer holds
    const otherLink = other ? liveCeyPassLink(other) : null;
    if (!otherLink || otherLink === member.ceypass_link_id) return null;
    let emailHint: string | null = null;
    try {
      const user = await this.ceypass.getUser(otherLink);
      emailHint = user.email ? maskEmail(user.email) : null;
    } catch (error) {
      this.logger.warn(
        `Telegram link hint: CeyPass email not read: ${errorMessage(error)}`,
      );
    }
    return { status: 'other_ceypass', email_hint: emailHint };
  }
}
